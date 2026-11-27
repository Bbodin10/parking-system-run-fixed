import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cron from 'node-cron';
import multer from 'multer';
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';

const DB_DIR = fs.existsSync(path.resolve('database')) ? path.resolve('database') : path.resolve('../database');
const VEHICLES_FILE = path.join(DB_DIR, 'vehicles_fallback.json');
function readFallbackVehicles() {
  try {
    if (fs.existsSync(VEHICLES_FILE)) {
      return JSON.parse(fs.readFileSync(VEHICLES_FILE, 'utf8') || '[]');
    }
  } catch (e) {
    console.warn('[vehicles fallback read error]', e.message);
  }
  return [];
}
function writeFallbackVehicles(list) {
  try {
    fs.mkdirSync(path.dirname(VEHICLES_FILE), { recursive: true });
    fs.writeFileSync(VEHICLES_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (e) {
    console.warn('[vehicles fallback write error]', e.message);
  }
}

const SLOTS_META_FILE = path.join(DB_DIR, 'slots_meta.json');
function readSlotsMeta() {
  try {
    if (fs.existsSync(SLOTS_META_FILE)) {
      return JSON.parse(fs.readFileSync(SLOTS_META_FILE, 'utf8') || '{}');
    }
  } catch (e) {
    console.warn('[slots_meta read error]', e.message);
  }
  return {};
}
function writeSlotsMeta(meta) {
  try {
    fs.mkdirSync(path.dirname(SLOTS_META_FILE), { recursive: true });
    fs.writeFileSync(SLOTS_META_FILE, JSON.stringify(meta, null, 2), 'utf8');
  } catch (e) {
    console.warn('[slots_meta write error]', e.message);
  }
}

const liveDistances = {};

const ALERT_CONFIGS_FILE = path.join(DB_DIR, 'alert_configs.json');
const SYSTEM_ALERTS_FILE = path.join(DB_DIR, 'system_alerts.json');

const DEFAULT_ALERT_CONFIG = {
  id: 'default_config',
  offline_timeout_sec: 120,
  enable_offline_alert: true,
  offline_priority: 'CRITICAL',
  enable_barrier_fault_alert: true,
  barrier_fault_priority: 'CRITICAL',
  barrier_stuck_sec: 300,
  enable_sensor_flapping_alert: true,
  sensor_flapping_priority: 'HIGH',
  sensor_flap_threshold: 5,
  enable_noshow_alert: true,
  noshow_priority: 'HIGH',
  enable_overtime_alert: true,
  overtime_priority: 'HIGH',
  enable_line_admin_notify: true,
  line_admin_min_priority: 'HIGH',
  cooldown_minutes: 15,
  enable_sound_alert: true,
  updated_at: new Date().toISOString()
};

let cachedAlertConfigs = null;

async function getAlertConfigs() {
  if (cachedAlertConfigs) return cachedAlertConfigs;
  try {
    const { data, error } = await db.from('alert_configs').select('*').maybeSingle();
    if (!error && data) {
      cachedAlertConfigs = { ...DEFAULT_ALERT_CONFIG, ...data };
      writeAlertConfigs(cachedAlertConfigs);
      return cachedAlertConfigs;
    }
  } catch (e) {
    console.warn('[getAlertConfigs Supabase error]', e.message);
  }
  cachedAlertConfigs = readAlertConfigs();
  return cachedAlertConfigs;
}

function readAlertConfigs() {
  if (cachedAlertConfigs) return cachedAlertConfigs;
  try {
    if (fs.existsSync(ALERT_CONFIGS_FILE)) {
      cachedAlertConfigs = { ...DEFAULT_ALERT_CONFIG, ...JSON.parse(fs.readFileSync(ALERT_CONFIGS_FILE, 'utf8') || '{}') };
      return cachedAlertConfigs;
    }
  } catch (e) {
    console.warn('[alert_configs read error]', e.message);
  }
  return { ...DEFAULT_ALERT_CONFIG };
}

function writeAlertConfigs(cfg) {
  cachedAlertConfigs = cfg;
  try {
    fs.mkdirSync(path.dirname(ALERT_CONFIGS_FILE), { recursive: true });
    fs.writeFileSync(ALERT_CONFIGS_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    console.warn('[alert_configs write error]', e.message);
  }
}

function readSystemAlerts() {
  try {
    if (fs.existsSync(SYSTEM_ALERTS_FILE)) {
      return JSON.parse(fs.readFileSync(SYSTEM_ALERTS_FILE, 'utf8') || '[]');
    }
  } catch (e) {
    console.warn('[system_alerts read error]', e.message);
  }
  return [];
}

function writeSystemAlerts(list) {
  try {
    fs.mkdirSync(path.dirname(SYSTEM_ALERTS_FILE), { recursive: true });
    fs.writeFileSync(SYSTEM_ALERTS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (e) {
    console.warn('[system_alerts write error]', e.message);
  }
}

const PRIORITY_RANK = {
  CRITICAL: 4,
  HIGH: 3,
  NORMAL: 2,
  INFO: 1
};

async function dispatchSystemAlert({ priority = 'NORMAL', sourceType = 'device', deviceId = null, slotId = null, title, message }) {
  try {
    const config = await getAlertConfigs();
    const now = new Date();
    const isEmergency = sourceType === 'user_emergency';

    // Check cooldown to prevent duplicate alerts (shorter 1-minute cooldown for user emergency)
    const cooldownMs = isEmergency ? (60 * 1000) : ((Number(config.cooldown_minutes) || 15) * 60 * 1000);
    
    // ดึง existing alerts จาก Supabase เพื่อให้ anti-spam ทำงานข้ามทุก instance (ทั้ง Railway และ Local)
    let existing = [];
    try {
      const { data: dbAlerts } = await db.from('system_alerts')
        .select('id, priority, source_type, device_id, slot_id, title, status, created_at')
        .order('created_at', { ascending: false })
        .limit(50);
      if (Array.isArray(dbAlerts)) existing = dbAlerts;
      else existing = readSystemAlerts();
    } catch (e) {
      existing = readSystemAlerts();
    }

    // Helper เปรียบเทียบหัวข้อโดยตัดตัวเลขนาทีออก ป้องกันข้อความแจ้งเตือนซ้ำรัวทุกนาที
    const cleanTitle = (t) => (t || '').replace(/\(\d+\s*นาที\)/g, '').replace(/\s+/g, ' ').trim();
    const targetClean = cleanTitle(title);

    const isRecentDuplicate = existing.some(a => {
      if (a.status !== 'active') return false;
      const timeDiff = now.getTime() - new Date(a.created_at).getTime();
      if (timeDiff >= cooldownMs) return false;

      // ถ้าเป็น alert สำหรับช่องจอดเดียวกัน
      if (slotId && a.slot_id === slotId && a.source_type === sourceType) {
        return true;
      }
      // ถ้าเป็น alert สำหรับอุปกรณ์เดียวกัน
      if (deviceId && a.device_id === deviceId && a.source_type === sourceType) {
        return true;
      }
      // ตรวจสอบชื่อหัวข้อแบบตัดตัวแปรเวลาออก
      return cleanTitle(a.title) === targetClean;
    });

    if (isRecentDuplicate) {
      return null;
    }

    const alertId = crypto.randomUUID();
    const newAlert = {
      id: alertId,
      priority,
      source_type: sourceType,
      device_id: deviceId,
      slot_id: slotId,
      title,
      message,
      status: 'active',
      notified_line: false,
      created_at: now.toISOString(),
      resolved_at: null
    };

    // Save to Supabase or fallback
    try {
      const { data, error } = await db.from('system_alerts').insert(newAlert).select('*').single();
      if (!error && data) {
        existing.unshift(data);
        writeSystemAlerts(existing.slice(0, 200));
      } else {
        throw error || new Error('insert failed');
      }
    } catch (dbErr) {
      existing.unshift(newAlert);
      writeSystemAlerts(existing.slice(0, 200));
    }

    // LINE Admin push notification according to priority setting (or always if emergency)
    const minRank = PRIORITY_RANK[config.line_admin_min_priority || 'HIGH'] || 3;
    const currentRank = PRIORITY_RANK[priority] || 2;
    const isLineEnabled = config.enable_line_admin_notify === true || config.enable_line_admin_notify === 'true';
    const shouldSendLine = (isLineEnabled && currentRank >= minRank) || isEmergency;

    if (shouldSendLine) {
      try {
        const { data: admins } = await db.from('users').select('id, name, line_user_id').eq('role', 'admin');
        const iconMap = { CRITICAL: '🔴 [CRITICAL ALERT] วิกฤต!', HIGH: '🟠 [HIGH ALERT] สำคัญ!', NORMAL: '🟡 [ALERT] ทั่วไป', INFO: '🔵 [INFO] แจ้งเตือน' };
        const thaiTime = now.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Bangkok' });
        const lineMsg = [
          isEmergency ? '🚨 [EMERGENCY REPORT] ผู้ใช้รายงานเหตุฉุกเฉิน!' : (iconMap[priority] || '⚠️ แจ้งเตือนระบบ'),
          '━━━━━━━━━━━━━━━━━━━',
          `📢 หัวข้อ: ${title}`,
          `💬 รายละเอียด: ${message}`,
          ...(slotId ? [`🅿️ ช่องจอด: ${slotId}`] : []),
          ...(deviceId ? [`⌁ อุปกรณ์: ${deviceId}`] : []),
          `⏱️ เวลา: ${thaiTime} น.`,
          '━━━━━━━━━━━━━━━━━━━',
          '🚨 กรุณาตรวจสอบและดำเนินการช่วยเหลือทันที'
        ].join('\n');

        let sent = false;
        for (const admin of admins || []) {
          if (admin.line_user_id) {
            const ok = await pushLine(admin.line_user_id, lineMsg);
            if (ok) sent = true;
          }
        }
        if (sent) {
          try {
            await db.from('system_alerts').update({ notified_line: true }).eq('id', alertId);
          } catch (e) { }
        }
      } catch (lineErr) {
        console.warn('[line admin push error]', lineErr.message);
      }
    }
    return newAlert;
  } catch (err) {
    console.error('[dispatchSystemAlert error]', err);
    return null;
  }
}

const app = express();
const configuredOrigins = [process.env.CORS_ORIGIN, process.env.CORS_ORIGIN_PROD]
  .filter(Boolean)
  .flatMap(s => s.split(','))
  .map(s => s.trim())
  .filter(Boolean);

const allowedOrigins = new Set([
  ...configuredOrigins,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
}));
app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const RATE = Number(process.env.RATE_PER_HOUR || 20), GRACE = 15;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 }, fileFilter(req, file, cb) { cb(null, /^image\/(png|jpeg|webp)$/.test(file.mimetype)); } });
const thaiDateTime = (date, time) => {
  const parts = String(time || '').split(':');
  const h = String(parts[0] || '0').padStart(2, '0');
  const m = String(parts[1] || '00').slice(0, 2).padStart(2, '0');
  return new Date(`${date}T${h}:${m}:00+07:00`);
};
const sign = u => jwt.sign({ id: u.id, role: u.role }, process.env.JWT_SECRET, { expiresIn: '12h' });
function auth(req, res, next) { try { const h = req.headers.authorization || ''; req.user = jwt.verify(h.replace(/^Bearer /, ''), process.env.JWT_SECRET); next(); } catch { return res.status(401).json({ error: 'unauthorized' }); } }
function admin(req, res, next) { if (req.user?.role !== 'admin') return res.status(403).json({ error: 'สำหรับผู้ดูแลระบบเท่านั้น' }); next(); }
function id() { return crypto.randomUUID(); }
async function userById(uid) { const { data } = await db.from('users').select('*').eq('id', uid).maybeSingle(); return data; }
async function pushLine(to, text) { if (!to || !process.env.LINE_CHANNEL_ACCESS_TOKEN) return false; const r = await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` }, body: JSON.stringify({ to, messages: [{ type: 'text', text }] }) }); if (!r.ok) console.error('LINE push failed', r.status, await r.text()); return r.ok; }
async function credit(uid, type, amount, reason) { const u = await userById(uid); const next = Number(u.credit || 0) + (type === 'add' ? amount : -amount); await db.from('users').update({ credit: next }).eq('id', uid); await db.from('credit_history').insert({ id: id(), user_id: uid, type, amount, reason, source: 'system' }); }
async function finishBooking(input, reason = 'manual') {
  const { data: b, error: loadError } = await db.from('bookings').select('*').eq('id', input.id).maybeSingle();
  if (loadError) throw loadError;
  if (!b) return { ok: false, error: 'booking not found' };
  if (['completed', 'cancelled', 'no_show'].includes(b.status)) return { ok: true, alreadyFinalized: true, reason };
  const now = new Date(), start = thaiDateTime(b.date, b.time);
  const actual = Math.max(0, Math.round((now - start) / 60000));
  const overtime = Math.max(0, actual - Number(b.duration) * 60);
  const slotsMeta = readSlotsMeta();
  const { data: s } = await db.from('slots').select('price_per_hour').eq('id', b.slot_id).maybeSingle();
  const slotRate = Number(s?.price_per_hour ?? slotsMeta[b.slot_id]?.price_per_hour ?? RATE);
  const overtimeAmount = Math.ceil(overtime / 60) * slotRate;
  const totalAmount = Number(b.amount) + overtimeAmount;
  const { data: claimed, error: claimError } = await db.from('bookings').update({ status: 'completed', exit_time: now.toISOString(), actual_minutes: actual, overtime_minutes: overtime, overtime_amount: overtimeAmount, amount: totalAmount }).eq('id', b.id).in('status', ['pending', 'active']).select('id').maybeSingle();
  if (claimError) throw claimError;
  if (!claimed) return { ok: true, alreadyFinalized: true, reason };
  if (overtimeAmount) await credit(b.user_id, 'reduce', overtimeAmount, `ค่าจอดเกินเวลา ${b.slot_id}`);
  await db.from('slots').update({ status: 'available', updated_at: now.toISOString() }).eq('id', b.slot_id);
  await db.from('devices').update({ state: 'closed', updated_at: now.toISOString() }).eq('type', 'barrier').eq('linked_slot', b.slot_id);
  const u = await userById(b.user_id);
  if (u?.line_user_id) {
    const actualStr = actual >= 60 ? `${Math.floor(actual / 60)} ชม. ${actual % 60} นาที` : `${actual} นาที`;
    const slip = [
      '🧾 [สลิปสรุปการจอดรถ]',
      '━━━━━━━━━━━━━━━━━━━',
      `🅿️ ช่องจอด: ${b.slot_id}`,
      ...(b.license_plate ? [`🚗 ทะเบียน: ${b.license_plate}${b.vehicle_type ? ` (${b.vehicle_type})` : ''}`] : []),
      `⏱️ ระยะเวลาจอดจริง: ${actualStr}`,
      `💰 ค่าบริการตามที่จอง: ฿${Number(b.amount).toLocaleString('th-TH')}`,
      ...(overtimeAmount > 0 ? [`⚠️ ค่าจอดเกินเวลา: ฿${overtimeAmount.toLocaleString('th-TH')}`] : []),
      '━━━━━━━━━━━━━━━━━━━',
      `💵 ยอดรวมสุทธิ: ฿${totalAmount.toLocaleString('th-TH')}`,
      `💳 เครดิตคงเหลือ: ฿${Number(u.credit || 0).toLocaleString('th-TH')}`,
      '━━━━━━━━━━━━━━━━━━━',
      '🙏 ขอบคุณที่ใช้บริการ Smart Parking ครับ'
    ].join('\n');
    await pushLine(u.line_user_id, slip);
  }
  return { ok: true, actual, overtimeAmount, reason };
}

let lifecycleRunning = false;
async function lifecycle() {
  if (lifecycleRunning) return;
  lifecycleRunning = true;
  try {
    const now = new Date();
    const alertCfg = await getAlertConfigs();
    const { data: bs, error } = await db.from('bookings').select('*').in('status', ['pending', 'active']);
    if (error) throw error;
    for (const b of bs || []) {
      const start = thaiDateTime(b.date, b.time), end = new Date(start.getTime() + Number(b.duration) * 3600000);
      const { data: sensor } = await db.from('devices').select('*').eq('type', 'sensor').eq('linked_slot', b.slot_id).limit(1).maybeSingle();
      const { data: barrier } = await db.from('devices').select('*').eq('type', 'barrier').eq('linked_slot', b.slot_id).limit(1).maybeSingle();
      const slotsMeta = readSlotsMeta();
      const enterCm = Number(slotsMeta[b.slot_id]?.sensor_enter_cm ?? 9.0);
      const exitCm = Number(slotsMeta[b.slot_id]?.sensor_exit_cm ?? 11.0);
      const liveDist = liveDistances[b.slot_id] ?? (typeof sensor?.distance_cm === 'number' && sensor.distance_cm > 0 ? sensor.distance_cm : null);
      const sensorFresh = sensor?.updated_at && now - new Date(sensor.updated_at) < 120000;

      const isDistOccupied = liveDist !== null && liveDist > 0 && liveDist <= enterCm;
      const isDistEmpty = liveDist !== null && (liveDist > exitCm || liveDist < 0);
      const isCarOccupied = isDistOccupied || (sensorFresh && sensor?.status === 'online' && (sensor?.presence === 'occupied' || sensor?.car_present === true));
      const isCarEmpty = isDistEmpty || (sensorFresh && (sensor?.presence === 'empty' || sensor?.car_present === false));

      const entry = b.entry_verified || isCarOccupied;
      const u = await userById(b.user_id);

      // เงื่อนไข No-Show: เกินเวลาเริ่มจอง 15 นาทีแล้วยังไม่มีการเข้าจอด
      const noShowCutoff = new Date(start.getTime() + GRACE * 60000);
      if (b.status === 'pending' && now >= noShowCutoff && !entry) {
        // 1. ปรับสถานะเป็น no_show (ตัดการควบคุมของผู้ใช้)
        await db.from('bookings').update({ status: 'no_show', no_show_checked: true }).eq('id', b.id).eq('status', 'pending');
        // 2. ปิดไม้กั้นช่องจอดลงมาทันที
        await db.from('devices').update({ state: 'closed', updated_at: now.toISOString() }).eq('type', 'barrier').eq('linked_slot', b.slot_id);
        // 3. เปลี่ยนสถานะช่องจอดกลับมาเป็นว่าง (available)
        await db.from('slots').update({ status: 'available', updated_at: now.toISOString() }).eq('id', b.slot_id);

        if (alertCfg.enable_noshow_alert) {
          dispatchSystemAlert({
            priority: alertCfg.noshow_priority || 'HIGH',
            sourceType: 'booking',
            slotId: b.slot_id,
            title: `ตัดสิทธิ์การจอง No-Show (ช่อง ${b.slot_id})`,
            message: `ไม่พบการเข้าจอดภายใน 15 นาทีหลังถึงเวลาเริ่มจอง ระบบตัดสิทธิ์ ปิดไม้กั้น และคืนสถานะช่องว่างแล้ว`
          }).catch(() => { });
        }

        if (u?.line_user_id) {
          const noShowMsg = [
            '❌ ยกเลิกการจองอัตโนมัติ (No-Show)',
            '━━━━━━━━━━━━━━━━━━━',
            `🅿️ ช่องจอด: ${b.slot_id}`,
            'ℹ️ ระบบตรวจไม่พบการเข้าจอดภายใน 15 นาทีหลังถึงเวลาเริ่มจอง',
            '🔒 ระบบตัดสิทธิ์การควบคุม ปิดไม้กั้น และคืนสถานะช่องจอดเป็น "ว่าง" เรียบร้อยแล้ว',
            '━━━━━━━━━━━━━━━━━━━',
            'หากต้องการใช้งาน กรุณาทำรายการจองใหม่อีกครั้งครับ'
          ].join('\n');
          await pushLine(u.line_user_id, noShowMsg);
        }
        continue;
      }

      // ตรวจพบรถเข้าจอด (อนุญาตให้เข้าจอดได้ตั้งแต่ 15 นาทีก่อนถึงเวลาจอง หรือหลังถึงเวลาจอง)
      const allowedEntryTime = new Date(start.getTime() - 15 * 60000);
      if (b.status === 'pending' && now >= allowedEntryTime && isCarOccupied) {
        await db.from('bookings').update({
          status: 'active',
          entry_verified: true,
          entry_time: b.entry_time || now.toISOString()
        }).eq('id', b.id).eq('status', 'pending');
        b.status = 'active';
        b.entry_verified = true;
      } else if (b.status === 'pending' && now >= start && entry) {
        await db.from('bookings').update({
          status: 'active',
          entry_verified: true,
          entry_time: b.entry_time || now.toISOString()
        }).eq('id', b.id).eq('status', 'pending');
        b.status = 'active';
        b.entry_verified = true;
      }

      const left = (end - now) / 60000;
      if (left > 0 && left <= Number(b.notify_before_min || 15) && !b.notified) {
        if (u?.line_user_id) {
          const remindMsg = [
            '⏰ แจ้งเตือน: ใกล้หมดเวลาจอดรถ!',
            '━━━━━━━━━━━━━━━━━━━',
            `🅿️ ช่องจอด: ${b.slot_id}`,
            `⏳ เวลาคงเหลือ: อีกประมาณ ${Math.ceil(left)} นาที`,
            '━━━━━━━━━━━━━━━━━━━',
            '⚠️ กรุณาเตรียมนำรถออก หรือกดจบการจอดเมื่อออกจากช่อง เพื่อป้องกันค่าบริการเกินเวลา (฿20/ชม.)'
          ].join('\n');
          await pushLine(u.line_user_id, remindMsg);
        }
        await db.from('bookings').update({ notified: true }).eq('id', b.id);
      }

      // ตรวจสอบจอดรถเกินเวลา (Overtime Alert)
      const overtimeMinutes = (now - end) / 60000;
      if (b.status === 'active' && overtimeMinutes >= 15) {
        if (alertCfg.enable_overtime_alert) {
          dispatchSystemAlert({
            priority: alertCfg.overtime_priority || 'HIGH',
            sourceType: 'booking',
            slotId: b.slot_id,
            title: `จอดรถเกินเวลา ช่อง ${b.slot_id} (${Math.floor(overtimeMinutes)} นาที)`,
            message: `รถจอดเกินเวลาที่จองไว้ ${Math.floor(overtimeMinutes)} นาที กำลังคิดค่าบริการส่วนเกินสะสม`
          }).catch(() => { });
        }
      }

      // เมื่อผู้ใช้ออกจากช่องจอด (เคยเข้าจอดแล้ว ไม่ว่าจะอยู่ในสถานะ active หรือ pending ที่ verify entry แล้ว และเซ็นเซอร์ตรวจไม่พบรถ):
      // ปิดไม้กั้นทุกจุดทันที และบันทึกจบการจอดอัตโนมัติ
      const carLeft = (b.status === 'active' || (b.status === 'pending' && b.entry_verified)) && isCarEmpty;
      if (carLeft) {
        // บังคับปิดไม้กั้นในระบบทันที
        await db.from('devices').update({ state: 'closed', updated_at: now.toISOString() }).eq('type', 'barrier').eq('linked_slot', b.slot_id);
        await finishBooking(b, 'sensor-exit');
        continue;
      }
      // หมายเหตุ: ไม่ auto-complete เมื่อหมดเวลา เพื่อให้ผู้ใช้อยู่ต่อได้ (overtime จะถูกคิดเมื่อกดจบการจอดหรือรถออก)
    }

    // ─── ตรวจสอบสุขภาพอุปกรณ์ฮาร์ดแวร์ (Device Health & Fault Monitoring) ───
    try {
      const { data: allDevices } = await db.from('devices').select('*');
      const offlineTimeoutMs = (alertCfg.offline_timeout_sec || 120) * 1000;

      for (const dev of allDevices || []) {
        const lastUpdated = dev.updated_at ? new Date(dev.updated_at).getTime() : 0;
        const isDead = (now.getTime() - lastUpdated) > offlineTimeoutMs;

        // 1. ตรวจสอบ Offline / Heartbeat Timeout
        if (isDead && dev.status !== 'offline') {
          await db.from('devices').update({ status: 'offline', updated_at: now.toISOString() }).eq('id', dev.id);
          if (alertCfg.enable_offline_alert) {
            dispatchSystemAlert({
              priority: alertCfg.offline_priority || 'CRITICAL',
              sourceType: 'device',
              deviceId: dev.id,
              slotId: dev.linked_slot,
              title: `อุปกรณ์ ${dev.name || dev.id} ขาดการเชื่อมต่อ (Offline)`,
              message: `ไม่พบสัญญาณ Heartbeat เกิน ${alertCfg.offline_timeout_sec} วินาที กรุณาตรวจสอบการเชื่อมต่อหรือการจ่ายไฟ`
            }).catch(() => { });
          }
        }

        // 2. ตรวจสอบไม้กั้นค้าง (Barrier Gate Stuck / Left Open Anomaly)
        if (dev.type === 'barrier' && dev.state === 'open' && alertCfg.enable_barrier_fault_alert) {
          const stuckSec = alertCfg.barrier_stuck_sec || 300;
          const gateOpenDuration = (now.getTime() - lastUpdated) / 1000;
          if (gateOpenDuration > stuckSec) {
            dispatchSystemAlert({
              priority: alertCfg.barrier_fault_priority || 'CRITICAL',
              sourceType: 'device',
              deviceId: dev.id,
              slotId: dev.linked_slot,
              title: `ไม้กั้นช่อง ${dev.linked_slot} เปิดค้างผิดปกติ`,
              message: `ไม้กั้นอยู่ในสถานะเปิดค้างนานกว่า ${Math.floor(gateOpenDuration / 60)} นาที ตรวจสอบกลไกหรือสิ่งกีดขวาง`
            }).catch(() => { });
          }
        }
      }
    } catch (devCheckErr) {
      console.warn('[lifecycle device check error]', devCheckErr.message);
    }
  } catch (error) { console.error('[lifecycle]', error); }
  finally { lifecycleRunning = false; }
}
app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));
app.post('/api/auth/line', async (req, res) => {
  try {
    const { code, redirectUri } = req.body; if (!code) return res.status(400).json({ error: 'Code จาก LINE ไม่ถูกต้อง' }); const clientId = process.env.LINE_LOGIN_CHANNEL_ID, clientSecret = process.env.LINE_LOGIN_CHANNEL_SECRET; if (!clientId || !clientSecret) return res.status(500).json({ error: 'ยังไม่ได้ตั้งค่า LINE Login' }); const params = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret }); const tokenRes = await fetch('https://api.line.me/oauth2/v2.1/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString() }); const tokenData = await tokenRes.json(); if (!tokenRes.ok) { console.error('[line token exchange error]', tokenData); throw new Error(tokenData.error_description || 'แลกเปลี่ยน Token กับ LINE ไม่สำเร็จ'); } const profileRes = await fetch('https://api.line.me/v2/profile', { headers: { Authorization: `Bearer ${tokenData.access_token}` } }); const profile = await profileRes.json(); if (!profileRes.ok || !profile.userId) throw new Error('ดึงข้อมูลโปรไฟล์จาก LINE ไม่สำเร็จ'); const lineUserId = profile.userId, displayName = profile.displayName || 'LINE User'; let currentUserId = null; const authHeader = req.headers.authorization || ''; if (authHeader.startsWith('Bearer ')) { try { const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET); currentUserId = decoded?.id; } catch { } } if (currentUserId) {
      const { data: existing } = await db.from('users').select('id,username,name').eq('line_user_id', lineUserId).maybeSingle(); if (existing && existing.id !== currentUserId) { await db.from('users').update({ line_user_id: null }).eq('id', existing.id); } await db.from('users').update({ line_user_id: lineUserId }).eq('id', currentUserId); const updated = await userById(currentUserId); delete updated.password_hash; delete updated.password; const linkMsg = [
        '🎉 เชื่อมต่อบัญชี LINE สำเร็จ!',
        '━━━━━━━━━━━━━━━━━━━',
        `👤 บัญชีผู้ใช้: ${updated.name}`,
        `💳 เครดิตปัจจุบัน: ฿${Number(updated.credit || 0).toLocaleString('th-TH')}`,
        '━━━━━━━━━━━━━━━━━━━',
        '✅ คุณจะได้รับการแจ้งเตือนสถานะการจอง เตือนหมดเวลา และสลิปค่าบริการผ่านแชทนี้อัตโนมัติ'
      ].join('\n');
      await pushLine(lineUserId, linkMsg); return res.json({ ok: true, mode: 'linked', user: updated });
    } else {
      let { data: matchingUsers } = await db.from('users').select('*').eq('line_user_id', lineUserId).order('created_at', { ascending: true }); let u = matchingUsers?.[0] || null; if (!u) {
        const randomCode = crypto.randomBytes(3).toString('hex').toLowerCase(); const newUser = { id: id(), username: `line_${randomCode}`, name: displayName, role: 'user', credit: 0, status: 'active', line_user_id: lineUserId, line_link_code: crypto.randomBytes(3).toString('hex').toUpperCase() }; const { data: created, error: createError } = await db.from('users').insert(newUser).select('*').single(); if (createError) throw createError; u = created; const welcomeMsg = [
          '🎉 ยินดีต้อนรับสู่ Smart Parking!',
          '━━━━━━━━━━━━━━━━━━━',
          `👤 บัญชี: ${displayName}`,
          '━━━━━━━━━━━━━━━━━━━',
          'เข้าสู่ระบบสำเร็จ พร้อมใช้งานระบบจองที่จอดรถและรับการแจ้งเตือนเรียลไทม์'
        ].join('\n');
        await pushLine(lineUserId, welcomeMsg);
      } delete u.password_hash; delete u.password; return res.json({ ok: true, mode: 'login', user: u, token: sign(u) });
    }
  } catch (error) { console.error('[line auth]', error); res.status(400).json({ error: error.message }); }
});
app.post('/api/auth/line/unlink', auth, async (req, res) => { try { await db.from('users').update({ line_user_id: null }).eq('id', req.user.id); const updated = await userById(req.user.id); delete updated.password_hash; delete updated.password; res.json({ ok: true, user: updated }); } catch (error) { res.status(400).json({ error: error.message }); } });
app.post('/api/auth/register', async (req, res) => { try { const { username, email, password, name } = req.body; if (!username || !password || !name) return res.status(400).json({ error: 'ข้อมูลไม่ครบถ้วน' }); const u = { id: id(), username, email: email?.toLowerCase(), password_hash: await bcrypt.hash(password, 10), name, role: 'user', credit: 0, status: 'active', line_link_code: crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase() }; const { data, error } = await db.from('users').insert(u).select('*').single(); if (error) throw error; delete data.password_hash; res.json({ user: data, token: sign(data) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/auth/login', async (req, res) => { try { const username = String(req.body.username || '').trim(), password = String(req.body.password || ''); if (!username || !password) return res.status(400).json({ error: 'กรุณากรอกชื่อผู้ใช้และรหัสผ่าน' }); const { data, error } = await db.from('users').select('*').or(`username.eq.${username},email.eq.${username}`).maybeSingle(); if (error) throw error; if (!data || data.status !== 'active' || !(data.password_hash ? await bcrypt.compare(password, data.password_hash) : data.password === password)) return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }); delete data.password_hash; delete data.password; res.json({ user: data, token: sign(data) }); } catch (error) { console.error('[login]', error); res.status(500).json({ error: 'เข้าสู่ระบบไม่สำเร็จ กรุณาตรวจสอบ Backend และ Supabase' }); } });
app.post('/api/auth/change-password', auth, async (req, res) => {
  try {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'กรุณากรอกรหัสผ่านปัจจุบันและรหัสผ่านใหม่' });
    }
    if (newPassword.length < 4) {
      return res.status(400).json({ error: 'รหัสผ่านใหม่ต้องมีความยาวอย่างน้อย 4 ตัวอักษร' });
    }
    const { data: u, error: fetchErr } = await db.from('users').select('*').eq('id', req.user.id).maybeSingle();
    if (fetchErr || !u) return res.status(404).json({ error: 'ไม่พบบัญชีผู้ใช้' });

    const isMatch = u.password_hash
      ? await bcrypt.compare(currentPassword, u.password_hash)
      : (u.password === currentPassword);
    if (!isMatch) {
      return res.status(400).json({ error: 'รหัสผ่านปัจจุบันไม่ถูกต้อง' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ error: 'รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านเดิม' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    const { error: updateErr } = await db.from('users').update({
      password_hash: newHash,
      password: null,
      updated_at: new Date().toISOString()
    }).eq('id', req.user.id);
    if (updateErr) throw updateErr;

    if (u.line_user_id) {
      const nowThai = new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });
      const secMsg = [
        '🔐 [แจ้งเตือนความปลอดภัย Smart Parking]',
        '━━━━━━━━━━━━━━━━━━━',
        `👤 บัญชีผู้ใช้: ${u.name}`,
        '✅ คุณได้ทำการเปลี่ยนรหัสผ่านสำเร็จเรียบร้อยแล้ว',
        `⏰ วันเวลา: ${nowThai} น.`,
        '━━━━━━━━━━━━━━━━━━━',
        '⚠️ หากคุณไม่ได้เป็นผู้ทำรายการนี้ กรุณาติดต่อผู้ดูแลระบบทันที'
      ].join('\n');
      pushLine(u.line_user_id, secMsg).catch(() => {});
    }

    res.json({ ok: true, message: 'เปลี่ยนรหัสผ่านสำเร็จเรียบร้อยแล้ว' });
  } catch (e) {
    console.error('[change-password error]', e);
    res.status(500).json({ error: e.message || 'เปลี่ยนรหัสผ่านไม่สำเร็จ' });
  }
});

app.patch('/api/auth/profile', auth, async (req, res) => {
  try {
    const patch = {};
    if (typeof req.body.name === 'string' && req.body.name.trim()) {
      patch.name = req.body.name.trim();
    }
    if (typeof req.body.email === 'string' && req.body.email.trim()) {
      patch.email = req.body.email.trim().toLowerCase();
    }
    if (!Object.keys(patch).length) {
      return res.status(400).json({ error: 'ไม่มีข้อมูลที่ต้องอัปเดต' });
    }
    patch.updated_at = new Date().toISOString();
    const { data, error } = await db.from('users').update(patch).eq('id', req.user.id).select('id,username,email,name,role,tier,credit,status,line_user_id,line_link_code,created_at').single();
    if (error) throw error;
    res.json({ ok: true, user: data, message: 'อัปเดตข้อมูลบัญชีสำเร็จ' });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.get('/api/bootstrap', auth, async (req, res) => {
  try {
    await lifecycle(); const out = {}; const required = ['slots', 'bookings', 'credit_history', 'devices']; const optional = ['credit_requests', 'maintenance_logs', 'parking_maps', 'vehicles']; const userFields = 'id,username,email,name,role,tier,credit,status,line_user_id,line_link_code,created_at'; let usersQuery = db.from('users').select(userFields); if (req.user.role !== 'admin') usersQuery = usersQuery.eq('id', req.user.id); const { data: users, error: userError } = await usersQuery; if (userError) throw userError; out.users = users || []; for (const table of required) { let query = db.from(table).select('*'); if (req.user.role !== 'admin' && ['bookings', 'credit_history'].includes(table)) query = query.eq('user_id', req.user.id); const { data, error } = await query; if (error) throw error; out[table] = data || []; }
    const slotsMeta = readSlotsMeta();
    out.slots = (out.slots || []).map(s => { const meta = slotsMeta[s.id] || {}; return { ...s, price_per_hour: s.price_per_hour !== undefined && s.price_per_hour !== null ? Number(s.price_per_hour) : (meta.price_per_hour ?? 20), pos_x: s.pos_x !== undefined && s.pos_x !== null ? Number(s.pos_x) : (meta.pos_x ?? null), pos_y: s.pos_y !== undefined && s.pos_y !== null ? Number(s.pos_y) : (meta.pos_y ?? null), type: s.type || meta.type || 'ลูกค้าทั่วไป', sensor_enter_cm: s.sensor_enter_cm !== undefined && s.sensor_enter_cm !== null ? Number(s.sensor_enter_cm) : (meta.sensor_enter_cm ?? 9.0), sensor_exit_cm: s.sensor_exit_cm !== undefined && s.sensor_exit_cm !== null ? Number(s.sensor_exit_cm) : (meta.sensor_exit_cm ?? 11.0) }; });
    out.devices = (out.devices || []).map(d => { if (d.type === 'sensor' && d.linked_slot && liveDistances[d.linked_slot] !== undefined) { return { ...d, distance_cm: d.distance_cm ?? liveDistances[d.linked_slot] }; } return d; });
    for (const table of optional) { let query = db.from(table).select('*'); if (req.user.role !== 'admin' && ['credit_requests', 'vehicles'].includes(table)) query = query.eq('user_id', req.user.id); const { data, error } = await query; if (error) { console.warn(`[bootstrap] optional table ${table}:`, error.message); if (table === 'vehicles') { out[table] = readFallbackVehicles().filter(v => req.user.role === 'admin' || v.user_id === req.user.id); } else out[table] = []; } else { out[table] = data || []; if (table === 'vehicles' && out[table].length === 0) { const fallback = readFallbackVehicles().filter(v => req.user.role === 'admin' || v.user_id === req.user.id); if (fallback.length > 0) out[table] = fallback; } } }
    const alertCfg = await getAlertConfigs();
    let systemAlerts = [];
    try {
      const { data: dbAlerts, error: alErr } = await db.from('system_alerts').select('*').order('created_at', { ascending: false }).limit(100);
      if (!alErr && Array.isArray(dbAlerts)) systemAlerts = dbAlerts;
      else systemAlerts = readSystemAlerts();
    } catch (e) { systemAlerts = readSystemAlerts(); }
    out.system_alerts = systemAlerts;
    out.alert_configs = alertCfg;
    res.json(out);
  } catch (error) { console.error('[bootstrap]', error); res.status(500).json({ error: `โหลดข้อมูลไม่สำเร็จ: ${error.message}` }); }
});
app.post('/api/bookings', auth, async (req, res) => {
  try {
    const { slotId, date, time, duration, vehicleId, vehicle_id, licensePlate, license_plate, vehicleType, vehicle_type, saveVehicle, save_vehicle } = req.body;
    if (!slotId || !date || !time || !duration) return res.status(400).json({ error: 'กรุณากรอกข้อมูลการจองให้ครบถ้วน' });
    const dur = Number(duration);
    if (!Number.isFinite(dur) || dur < 1) return res.status(400).json({ error: 'จำนวนชั่วโมงต้องไม่ต่ำกว่า 1' });
    const u = await userById(req.user.id);
    const slotsMeta = readSlotsMeta();
    const { data: slot, error: slotError } = await db.from('slots').select('status, price_per_hour').eq('id', slotId).maybeSingle();
    if (slotError) return res.status(500).json({ error: slotError.message });
    if (!slot || slot.status !== 'available') return res.status(400).json({ error: 'ช่องจอดนี้ไม่ว่างหรือกำลังซ่อมบำรุง' });

    const slotRate = Number(slot?.price_per_hour ?? slotsMeta[slotId]?.price_per_hour ?? RATE);
    const amount = dur * slotRate;
    const userCredit = Number(u?.credit || 0);
    if (userCredit < amount) {
      return res.status(400).json({
        error: `เครดิตของคุณไม่เพียงพอสำหรับการจอง (ต้องใช้ ฿${amount.toLocaleString('th-TH')} แต่คุณมี ฿${userCredit.toLocaleString('th-TH')}) กรุณาส่งคำขอเติมเครดิตในระบบก่อนทำรายการ`
      });
    }
    const start = thaiDateTime(date, time);
    if (start <= new Date()) return res.status(400).json({ error: 'เวลาเริ่มจองต้องเป็นเวลาในอนาคต' });

    const vId = vehicleId || vehicle_id || null;
    const lPlate = String(licensePlate || license_plate || '').trim();
    const vType = String(vehicleType || vehicle_type || 'รถเก๋ง (Sedan)').trim();
    const shouldSave = Boolean(saveVehicle ?? save_vehicle);

    if (shouldSave && lPlate && !vId) {
      try {
        const newV = {
          id: id(),
          user_id: u.id,
          license_plate: lPlate,
          vehicle_type: vType,
          is_default: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        const { error: vErr } = await db.from('vehicles').insert(newV);
        if (vErr) {
          const all = readFallbackVehicles();
          if (!all.some(x => x.user_id === u.id && x.license_plate === lPlate)) {
            all.unshift(newV);
            writeFallbackVehicles(all);
          }
        }
      } catch (err) {
        console.warn('[auto save vehicle]', err.message);
      }
    }

    const status = 'pending';
    const b = {
      id: id(),
      slot_id: slotId,
      user_id: u.id,
      date,
      time,
      duration: dur,
      amount,
      status,
      ...(vId ? { vehicle_id: vId } : {}),
      ...(lPlate ? { license_plate: lPlate } : {}),
      ...(vType ? { vehicle_type: vType } : {})
    };
    let { data, error } = await db.from('bookings').insert(b).select('*').single();
    if (error) {
      // หากยังไม่ได้รัน migration 005 ให้ retry แบบไม่มีคอลัมน์ยานพาหนะ แล้วแนบข้อมูลส่งกลับ
      const strippedB = { id: b.id, slot_id: b.slot_id, user_id: b.user_id, date: b.date, time: b.time, duration: b.duration, amount: b.amount, status: b.status };
      const fallbackResult = await db.from('bookings').insert(strippedB).select('*').single();
      if (fallbackResult.error) return res.status(400).json({ error: fallbackResult.error.message });
      data = { ...fallbackResult.data, vehicle_id: vId, license_plate: lPlate, vehicle_type: vType };
    }
    await db.from('slots').update({ status: 'booked' }).eq('id', slotId);
    await credit(u.id, 'reduce', amount, `ชำระค่าจองช่อง ${slotId}`);
    const updatedU = await userById(u.id);
    if (updatedU?.line_user_id) {
      const bookMsg = [
        '🅿️ ยืนยันการจองที่จอดรถสำเร็จ!',
        '━━━━━━━━━━━━━━━━━━━',
        `📍 ช่องจอด: ${slotId}`,
        ...(lPlate ? [`🚗 ทะเบียน: ${lPlate}${vType ? ` (${vType})` : ''}`] : []),
        `📅 วันที่: ${date}`,
        `⏰ เวลาเริ่ม: ${String(time).slice(0, 5)} น. (${dur} ชม.)`,
        `💰 ค่าบริการ: ฿${amount.toLocaleString('th-TH')}`,
        `💳 เครดิตคงเหลือ: ฿${Number(updatedU.credit || 0).toLocaleString('th-TH')}`,
        '━━━━━━━━━━━━━━━━━━━',
        'ℹ️ กรุณาเข้าจอดภายใน 15 นาทีหลังถึงเวลาเริ่มจอง',
        'ℹ️ สามารถกดยกเลิกการจองได้ทุกเมื่อก่อนนำรถเข้าจอด (คืนเครดิตเต็มจำนวน)'
      ].join('\n');
      await pushLine(updatedU.line_user_id, bookMsg);
    }
    res.json(data);
  } catch (err) {
    console.error('[booking error]', err);
    res.status(500).json({ error: err.message || 'จองที่จอดรถไม่สำเร็จ' });
  }
});

// ─── Vehicles API (เพิ่ม, ลบ, แก้ไข ข้อมูลยานพาหนะ) ───
app.get('/api/vehicles', auth, async (req, res) => {
  try {
    let query = db.from('vehicles').select('*');
    if (req.user.role !== 'admin' || req.query.self === 'true') {
      query = query.eq('user_id', req.user.id);
    }
    const { data, error } = await query.order('is_default', { ascending: false }).order('created_at', { ascending: false });
    if (!error && Array.isArray(data)) return res.json(data);
    const fallback = readFallbackVehicles().filter(v => (req.user.role === 'admin' && req.query.self !== 'true') || v.user_id === req.user.id);
    res.json(fallback);
  } catch (e) {
    const fallback = readFallbackVehicles().filter(v => (req.user.role === 'admin' && req.query.self !== 'true') || v.user_id === req.user.id);
    res.json(fallback);
  }
});

app.post('/api/vehicles', auth, async (req, res) => {
  try {
    const { license_plate, licensePlate, vehicle_type, vehicleType, brand, model, color, is_default, isDefault } = req.body;
    const plate = String(license_plate || licensePlate || '').trim();
    const type = String(vehicle_type || vehicleType || 'รถเก๋ง (Sedan)').trim();
    if (!plate) return res.status(400).json({ error: 'กรุณาระบุเลขป้ายทะเบียนรถ' });
    const markDefault = Boolean(is_default ?? isDefault);

    const newVehicle = {
      id: id(),
      user_id: req.user.id,
      license_plate: plate,
      vehicle_type: type,
      brand: String(brand || '').trim(),
      model: String(model || '').trim(),
      color: String(color || '').trim(),
      is_default: markDefault,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    if (markDefault) {
      try {
        await db.from('vehicles').update({ is_default: false }).eq('user_id', req.user.id);
      } catch (ignore) { }
    }

    try {
      const { data, error } = await db.from('vehicles').insert(newVehicle).select('*').single();
      if (!error && data) return res.json(data);
    } catch (ignore) { }

    // Fallback store
    const all = readFallbackVehicles();
    if (markDefault) {
      all.forEach(v => { if (v.user_id === req.user.id) v.is_default = false; });
    }
    all.unshift(newVehicle);
    writeFallbackVehicles(all);
    res.json(newVehicle);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/vehicles/:id', auth, async (req, res) => {
  try {
    const vid = req.params.id;
    const { license_plate, licensePlate, vehicle_type, vehicleType, brand, model, color, is_default, isDefault } = req.body;
    const updates = { updated_at: new Date().toISOString() };
    if (license_plate !== undefined || licensePlate !== undefined) updates.license_plate = String(license_plate || licensePlate).trim();
    if (vehicle_type !== undefined || vehicleType !== undefined) updates.vehicle_type = String(vehicle_type || vehicleType).trim();
    if (brand !== undefined) updates.brand = String(brand).trim();
    if (model !== undefined) updates.model = String(model).trim();
    if (color !== undefined) updates.color = String(color).trim();
    if (is_default !== undefined || isDefault !== undefined) {
      const markDefault = Boolean(is_default ?? isDefault);
      updates.is_default = markDefault;
      if (markDefault) {
        try {
          await db.from('vehicles').update({ is_default: false }).eq('user_id', req.user.id);
        } catch (ignore) { }
      }
    }

    try {
      const { data, error } = await db.from('vehicles').update(updates).eq('id', vid).eq('user_id', req.user.id).select('*').single();
      if (!error && data) return res.json(data);
    } catch (ignore) { }

    // Fallback store
    const all = readFallbackVehicles();
    const idx = all.findIndex(v => v.id === vid && (v.user_id === req.user.id || req.user.role === 'admin'));
    if (idx === -1) return res.status(404).json({ error: 'ไม่พบข้อมูลยานพาหนะ' });
    if (updates.is_default) {
      all.forEach(v => { if (v.user_id === req.user.id) v.is_default = false; });
    }
    all[idx] = { ...all[idx], ...updates };
    writeFallbackVehicles(all);
    res.json(all[idx]);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/vehicles/:id', auth, async (req, res) => {
  try {
    const vid = req.params.id;
    try {
      let q = db.from('vehicles').delete().eq('id', vid);
      if (req.user.role !== 'admin') q = q.eq('user_id', req.user.id);
      await q;
    } catch (ignore) { }
    const all = readFallbackVehicles().filter(v => !(v.id === vid && (v.user_id === req.user.id || req.user.role === 'admin')));
    writeFallbackVehicles(all);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/bookings/:id/cancel', auth, async (req, res) => {
  try {
    const { data: b } = await db.from('bookings').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!b) return res.status(404).json({ error: 'ไม่พบรายการจอง' });
    if (b.status !== 'pending') return res.status(400).json({ error: 'ยกเลิกได้เฉพาะรายการที่อยู่ในสถานะรอเข้าจอดเท่านั้น' });

    // ตรวจสอบเซ็นเซอร์ว่ามีรถเข้าจอดแล้วหรือไม่ หากมีรถจอดอยู่ห้ามยกเลิก
    const { data: cancelSensor } = await db.from('devices').select('*').eq('type', 'sensor').eq('linked_slot', b.slot_id).limit(1).maybeSingle();
    const cancelSlotsMeta = readSlotsMeta();
    const { data: cancelSlot } = await db.from('slots').select('sensor_enter_cm').eq('id', b.slot_id).maybeSingle();
    const cancelEnterCm = Number(cancelSlot?.sensor_enter_cm ?? cancelSlotsMeta[b.slot_id]?.sensor_enter_cm ?? 9.0);
    const cancelLiveDist = liveDistances[b.slot_id] ?? (typeof cancelSensor?.distance_cm === 'number' && cancelSensor.distance_cm > 0 ? cancelSensor.distance_cm : null);
    const cancelHasCar = (cancelLiveDist !== null && cancelLiveDist > 0 && cancelLiveDist <= cancelEnterCm) || (cancelSensor?.presence === 'occupied' || cancelSensor?.car_present === true);
    if (cancelHasCar) {
      return res.status(400).json({
        error: `ไม่สามารถยกเลิกการจองได้ เนื่องจากมีรถจอดอยู่ในช่อง ${b.slot_id} แล้ว (กรุณานำรถออกก่อน)`
      });
    }

    const cancelNow = new Date().toISOString();
    await db.from('bookings').update({ status: 'cancelled', updated_at: cancelNow }).eq('id', b.id);
    await db.from('slots').update({ status: 'available', updated_at: cancelNow }).eq('id', b.slot_id);
    // ปิดไม้กั้นช่องจอดลงมาทันทีเมื่อยกเลิกการจอง
    await db.from('devices').update({ state: 'closed', updated_at: cancelNow }).eq('type', 'barrier').eq('linked_slot', b.slot_id);
    await credit(req.user.id, 'add', b.amount, `คืนเครดิตจากการยกเลิก ${b.slot_id}`);
    const u = await userById(req.user.id);
    if (u?.line_user_id) {
      const cancelMsg = [
        '↩️ ยกเลิกการจองสำเร็จ',
        '━━━━━━━━━━━━━━━━━━━',
        `🅿️ ช่องจอด: ${b.slot_id}`,
        `📅 วันที่: ${b.date}`,
        `⏰ เวลาเริ่ม: ${String(b.time).slice(0, 5)} น.`,
        `💰 คืนเครดิตเข้าบัญชี: +฿${Number(b.amount).toLocaleString('th-TH')}`,
        `💳 เครดิตคงเหลือ: ฿${Number(u.credit || 0).toLocaleString('th-TH')}`,
        '━━━━━━━━━━━━━━━━━━━',
        'ระบบได้ทำการคืนเครดิตเข้าบัญชีของคุณเรียบร้อยแล้ว'
      ].join('\n');
      await pushLine(u.line_user_id, cancelMsg);
    }
    res.json({ ok: true, refundedAmount: b.amount });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/bookings/:id/finish', auth, async (req, res) => {
  try {
    const { data: b, error } = await db.from('bookings')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error || !b) return res.status(404).json({ error: 'ไม่พบรายการจอง' });
    if (!['pending', 'active'].includes(b.status)) {
      return res.status(400).json({ error: 'รายการจองไม่ได้อยู่ในสถานะที่จบการจอดได้' });
    }

    // 1. ตรวจสอบสถานะเซ็นเซอร์ประจำช่องจอด
    const { data: sensor } = await db.from('devices')
      .select('*')
      .eq('type', 'sensor')
      .eq('linked_slot', b.slot_id)
      .limit(1)
      .maybeSingle();

    const { data: slot } = await db.from('slots')
      .select('*')
      .eq('id', b.slot_id)
      .maybeSingle();

    const slotsMeta = readSlotsMeta();
    const enterCm = Number(slot?.sensor_enter_cm ?? slotsMeta[b.slot_id]?.sensor_enter_cm ?? 9.0);
    const liveDist = liveDistances[b.slot_id] ?? (typeof sensor?.distance_cm === 'number' && sensor.distance_cm > 0 ? sensor.distance_cm : null);

    const isDistOccupied = liveDist !== null && liveDist > 0 && liveDist <= enterCm;
    const isPresenceOccupied = sensor?.presence === 'occupied' || sensor?.car_present === true;

    // หากเซ็นเซอร์ตรวจพบว่ายังมีรถจอดอยู่ในช่อง ห้ามจบการจอด
    if (isDistOccupied || isPresenceOccupied) {
      const distInfo = liveDist !== null ? ` (วัดระยะได้ ${liveDist} ซม.)` : '';
      return res.status(400).json({
        error: `ไม่สามารถจบการจอดได้ เนื่องจากยังมีรถจอดอยู่ในช่อง ${b.slot_id}${distInfo} กรุณานำรถออกจากช่องจอดก่อนกดจบการจอด`
      });
    }

    // 2. ไม่มีรถจอดในช่องแล้ว -> สั่งจบการจอดทันที
    const result = await finishBooking(b, 'user-finish');
    res.json(result);
  } catch (err) {
    console.error('[finish booking error]', err);
    res.status(500).json({ error: err.message || 'เกิดข้อผิดพลาดในการจบการจอด' });
  }
});
app.post('/api/bookings/:id/test-remind', auth, async (req, res) => {
  try {
    const { data: b, error } = await db.from('bookings').select('*').eq('id', req.params.id).maybeSingle(); if (error || !b) return res.status(404).json({ error: 'ไม่พบรายการจอง' }); if (b.user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'ไม่มีสิทธิ์' }); const u = await userById(b.user_id); if (!u?.line_user_id) return res.status(400).json({ error: 'คุณยังไม่ได้เชื่อมต่อ LINE' }); const msg = [
      '⏰ [จำลองแจ้งเตือน] ใกล้หมดเวลาจอดรถ!',
      '━━━━━━━━━━━━━━━━━━━',
      `🅿️ ช่องจอด: ${b.slot_id}`,
      '⏳ เวลาคงเหลือ: อีกประมาณ 15 นาที',
      '━━━━━━━━━━━━━━━━━━━',
      '⚠️ กรุณาเตรียมนำรถออก หรือกดจบการจอดเมื่อออกจากช่อง เพื่อป้องกันค่าบริการเกินเวลา (฿20/ชม.)'
    ].join('\n');
    const ok = await pushLine(u.line_user_id, msg); res.json({ ok, lineSent: ok });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/auth/line/test-message', auth, async (req, res) => {
  try {
    const u = await userById(req.user.id); if (!u?.line_user_id) return res.status(400).json({ error: 'คุณยังไม่ได้เชื่อมต่อ LINE' }); const msg = [
      '🔔 ทดสอบระบบแจ้งเตือน Smart Parking',
      '━━━━━━━━━━━━━━━━━━━',
      `👤 บัญชี: ${u.name}`,
      `💳 เครดิตคงเหลือ: ฿${Number(u.credit || 0).toLocaleString('th-TH')}`,
      '📱 บอท: Parking Alert Bot (@302ypwvm)',
      '━━━━━━━━━━━━━━━━━━━',
      '✅ ระบบเชื่อมต่อสมบูรณ์และพร้อมส่งการแจ้งเตือนแบบเรียลไทม์'
    ].join('\n');
    const ok = await pushLine(u.line_user_id, msg); res.json({ ok, lineSent: ok });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/devices/:id/toggle', auth, async (req, res) => {
  const { data: d } = await db.from('devices').select('*').eq('id', req.params.id).maybeSingle();
  if (!d || d.type !== 'barrier') return res.status(404).json({ error: 'ไม่พบอุปกรณ์ควบคุมช่องจอด' });
  if (req.user.role !== 'admin') {
    const { data: bookings } = await db.from('bookings').select('*').eq('user_id', req.user.id).in('status', ['pending', 'active']);
    const b = (bookings || []).find(x => x.slot_id === d.linked_slot);
    if (!b) return res.status(403).json({ error: 'ควบคุมได้เฉพาะช่องที่คุณจองไว้เท่านั้น (ต้องอยู่ในสถานะ pending หรือ active)' });

    // ตรวจสอบเงื่อนไขการควบคุมไม้กั้น
    if (b.status === 'pending') {
      const now = new Date();
      const start = thaiDateTime(b.date, b.time);
      const cutoff = new Date(start.getTime() - 15 * 60 * 1000);
      if (now < cutoff) {
        const cutoffStr = cutoff.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });
        return res.status(403).json({ error: `ยังไม่สามารถควบคุมไม้กั้นได้ในขณะนี้ (สามารถควบคุมได้ตั้งแต่ 15 นาทีก่อนถึงเวลาจอง คือเวลา ${cutoffStr} น. เป็นต้นไป)` });
      }
      const noShowCutoff = new Date(start.getTime() + GRACE * 60000);
      if (now >= noShowCutoff && !b.entry_verified) {
        await db.from('bookings').update({ status: 'no_show', no_show_checked: true }).eq('id', b.id);
        await db.from('devices').update({ state: 'closed', updated_at: now.toISOString() }).eq('id', d.id);
        await db.from('slots').update({ status: 'available', updated_at: now.toISOString() }).eq('id', d.linked_slot);
        return res.status(403).json({ error: 'เกินเวลาเริ่มจอง 15 นาทีแล้ว (No-Show) ระบบตัดการควบคุม ปิดไม้กั้น และคืนสถานะช่องจอดเป็นว่างแล้ว' });
      }
    }
  }
  const state = d.state === 'open' ? 'closed' : 'open';
  const { data, error } = await db.from('devices').update({ state, updated_at: new Date().toISOString() }).eq('id', d.id).select('*').single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});
app.patch('/api/admin/users/:id', auth, admin, async (req, res) => { try { const patch = {}; if (['admin', 'user'].includes(req.body.role)) patch.role = req.body.role; if (['active', 'inactive'].includes(req.body.status)) patch.status = req.body.status; if (typeof req.body.name === 'string' && req.body.name.trim()) patch.name = req.body.name.trim(); if (!Object.keys(patch).length) return res.status(400).json({ error: 'ไม่มีข้อมูลที่ต้องแก้ไข' }); const { data, error } = await db.from('users').update(patch).eq('id', req.params.id).select('*').single(); if (error) throw error; res.json(data); } catch (e) { res.status(400).json({ error: e.message }); } });
app.patch('/api/admin/devices/:id', auth, admin, async (req, res) => { try { const patch = {}; if (typeof req.body.name === 'string' && req.body.name.trim()) patch.name = req.body.name.trim(); if (typeof req.body.linked_slot === 'string' || req.body.linked_slot === null) patch.linked_slot = req.body.linked_slot; if (['online', 'offline', 'error'].includes(req.body.status)) patch.status = req.body.status; patch.updated_at = new Date().toISOString(); const { data, error } = await db.from('devices').update(patch).eq('id', req.params.id).select('*').single(); if (error) throw error; res.json(data); } catch (e) { res.status(400).json({ error: e.message }); } });
app.patch('/api/admin/slots/:id', auth, admin, async (req, res) => { try { const patch = {}; const metaPatch = {}; if (typeof req.body.code === 'string' && req.body.code.trim()) patch.code = req.body.code.trim(); if (['available', 'booked', 'unavailable'].includes(req.body.status)) patch.status = req.body.status; if (typeof req.body.type === 'string' && req.body.type.trim()) { patch.type = req.body.type.trim(); metaPatch.type = patch.type; } if (req.body.price_per_hour !== undefined && req.body.price_per_hour !== null && !isNaN(Number(req.body.price_per_hour))) { patch.price_per_hour = Math.max(0, Number(req.body.price_per_hour)); metaPatch.price_per_hour = patch.price_per_hour; } if (req.body.pos_x !== undefined) { patch.pos_x = req.body.pos_x === null ? null : Number(req.body.pos_x); metaPatch.pos_x = patch.pos_x; } if (req.body.pos_y !== undefined) { patch.pos_y = req.body.pos_y === null ? null : Number(req.body.pos_y); metaPatch.pos_y = patch.pos_y; } if (req.body.sensor_enter_cm !== undefined && req.body.sensor_enter_cm !== null && !isNaN(Number(req.body.sensor_enter_cm))) { const val = Math.max(1, Math.min(200, Number(req.body.sensor_enter_cm))); patch.sensor_enter_cm = val; metaPatch.sensor_enter_cm = val; } if (req.body.sensor_exit_cm !== undefined && req.body.sensor_exit_cm !== null && !isNaN(Number(req.body.sensor_exit_cm))) { const val = Math.max(1, Math.min(200, Number(req.body.sensor_exit_cm))); patch.sensor_exit_cm = val; metaPatch.sensor_exit_cm = val; } const allMeta = readSlotsMeta(); allMeta[req.params.id] = { ...(allMeta[req.params.id] || {}), ...metaPatch }; writeSlotsMeta(allMeta); patch.updated_at = new Date().toISOString(); let updatedData = null; try { const { data, error } = await db.from('slots').update(patch).eq('id', req.params.id).select('*').single(); if (error) throw error; updatedData = data; } catch (dbErr) { console.warn('[slots update fallback]', dbErr.message); const safePatch = {}; if (patch.code) safePatch.code = patch.code; if (patch.status) safePatch.status = patch.status; if (patch.type) safePatch.type = patch.type; safePatch.updated_at = patch.updated_at; const { data: fbData, error: fbErr } = await db.from('slots').update(safePatch).eq('id', req.params.id).select('*').single(); if (fbErr) throw fbErr; updatedData = fbData; } const merged = { ...updatedData, price_per_hour: updatedData.price_per_hour ?? allMeta[req.params.id]?.price_per_hour ?? 20, pos_x: updatedData.pos_x ?? allMeta[req.params.id]?.pos_x ?? null, pos_y: updatedData.pos_y ?? allMeta[req.params.id]?.pos_y ?? null, type: updatedData.type || allMeta[req.params.id]?.type || 'ลูกค้าทั่วไป', sensor_enter_cm: updatedData.sensor_enter_cm ?? allMeta[req.params.id]?.sensor_enter_cm ?? 9.0, sensor_exit_cm: updatedData.sensor_exit_cm ?? allMeta[req.params.id]?.sensor_exit_cm ?? 11.0 }; res.json(merged); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/admin/slots/swap', auth, admin, async (req, res) => { try { const { firstId, secondId } = req.body; const { data: slots, error } = await db.from('slots').select('id,floor,slot_order').in('id', [firstId, secondId]); if (error) throw error; if (!slots || slots.length !== 2) return res.status(404).json({ error: 'ไม่พบช่องจอด' }); const a = slots.find(x => x.id === firstId), b = slots.find(x => x.id === secondId); await db.from('slots').update({ floor: b.floor, slot_order: b.slot_order, updated_at: new Date().toISOString() }).eq('id', a.id); await db.from('slots').update({ floor: a.floor, slot_order: a.slot_order, updated_at: new Date().toISOString() }).eq('id', b.id); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/admin/maintenance', auth, admin, async (req, res) => { try { const { slotId, problemDetail } = req.body; if (!slotId || !String(problemDetail || '').trim()) return res.status(400).json({ error: 'กรุณาระบุช่องจอดและรายละเอียด' }); const { data, error } = await db.from('maintenance_logs').insert({ id: id(), slot_id: slotId, problem_detail: String(problemDetail).trim(), status: 'open' }).select('*').single(); if (error) throw error; await db.from('slots').update({ status: 'unavailable', updated_at: new Date().toISOString() }).eq('id', slotId); res.json(data); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/admin/maintenance/:id/resolve', auth, admin, async (req, res) => { try { const { data: m, error } = await db.from('maintenance_logs').select('*').eq('id', req.params.id).maybeSingle(); if (error) throw error; if (!m) return res.status(404).json({ error: 'ไม่พบรายการซ่อม' }); await db.from('maintenance_logs').update({ status: 'resolved', resolved_at: new Date().toISOString() }).eq('id', m.id); await db.from('slots').update({ status: 'available', updated_at: new Date().toISOString() }).eq('id', m.slot_id); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/admin/maps', auth, admin, upload.single('image'), async (req, res) => { try { if (!req.file) return res.status(400).json({ error: 'กรุณาเลือกไฟล์ PNG, JPG หรือ WebP' }); const floor = Number(req.body.floor || 1); const ext = req.file.mimetype === 'image/png' ? 'png' : req.file.mimetype === 'image/webp' ? 'webp' : 'jpg'; const path = `floor-${floor}/${Date.now()}-${crypto.randomUUID()}.${ext}`; const { error: uploadError } = await db.storage.from('parking-maps').upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: false }); if (uploadError) throw uploadError; const { data: urlData } = db.storage.from('parking-maps').getPublicUrl(path); const { data, error } = await db.from('parking_maps').insert({ id: id(), name: String(req.body.name || `ผังชั้น ${floor}`), floor, image_url: urlData.publicUrl, created_by: req.user.id }).select('*').single(); if (error) throw error; res.json(data); } catch (e) { res.status(400).json({ error: e.message }); } });
app.patch('/api/admin/maps/:id', auth, admin, upload.single('image'), async (req, res) => { try { const { data: map, error: fetchError } = await db.from('parking_maps').select('*').eq('id', req.params.id).maybeSingle(); if (fetchError) throw fetchError; if (!map) return res.status(404).json({ error: 'ไม่พบผังลานจอด' }); const updates = {}; if (req.body.name && String(req.body.name).trim()) { updates.name = String(req.body.name).trim(); } if (req.body.floor) { updates.floor = Number(req.body.floor); } if (req.file) { const floor = updates.floor || map.floor || 1; const ext = req.file.mimetype === 'image/png' ? 'png' : req.file.mimetype === 'image/webp' ? 'webp' : 'jpg'; const path = `floor-${floor}/${Date.now()}-${crypto.randomUUID()}.${ext}`; const { error: uploadError } = await db.storage.from('parking-maps').upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: false }); if (uploadError) throw uploadError; const { data: urlData } = db.storage.from('parking-maps').getPublicUrl(path); updates.image_url = urlData.publicUrl; try { const url = new URL(map.image_url); const pathParts = url.pathname.split('/object/public/parking-maps/'); if (pathParts.length > 1) { const storagePath = decodeURIComponent(pathParts[1]); await db.storage.from('parking-maps').remove([storagePath]); } } catch (storageErr) { console.warn('[map update] old storage remove warning:', storageErr.message); } } if (Object.keys(updates).length === 0) { return res.status(400).json({ error: 'ไม่มีข้อมูลที่ต้องอัปเดต' }); } const { data, error } = await db.from('parking_maps').update(updates).eq('id', map.id).select('*').single(); if (error) throw error; res.json(data); } catch (e) { res.status(400).json({ error: e.message }); } });
app.delete('/api/admin/maps/:id', auth, admin, async (req, res) => { try { const { data: map, error: fetchError } = await db.from('parking_maps').select('*').eq('id', req.params.id).maybeSingle(); if (fetchError) throw fetchError; if (!map) return res.status(404).json({ error: 'ไม่พบผังลานจอด' }); try { const url = new URL(map.image_url); const pathParts = url.pathname.split('/object/public/parking-maps/'); if (pathParts.length > 1) { const storagePath = decodeURIComponent(pathParts[1]); await db.storage.from('parking-maps').remove([storagePath]); } } catch (storageErr) { console.warn('[map delete] storage remove warning:', storageErr.message); } const { error: dbError } = await db.from('parking_maps').delete().eq('id', map.id); if (dbError) throw dbError; res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); } });

// ─── Admin: Alert Configuration & System Alerts ───
app.get('/api/admin/alert-configs', auth, admin, async (req, res) => {
  res.json(await getAlertConfigs());
});

app.patch('/api/admin/alert-configs', auth, admin, async (req, res) => {
  try {
    const current = await getAlertConfigs();
    const updated = { ...current, ...req.body, updated_at: new Date().toISOString() };
    cachedAlertConfigs = updated;
    writeAlertConfigs(updated);
    try {
      await db.from('alert_configs').upsert(updated);
    } catch (ignore) { }
    res.json(updated);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/admin/system-alerts', auth, admin, async (req, res) => {
  try {
    const { data, error } = await db.from('system_alerts').select('*').order('created_at', { ascending: false }).limit(100);
    if (!error && Array.isArray(data)) return res.json(data);
    res.json(readSystemAlerts());
  } catch (e) {
    res.json(readSystemAlerts());
  }
});

app.post('/api/admin/system-alerts/:id/acknowledge', auth, admin, async (req, res) => {
  try {
    const alertId = req.params.id;
    try {
      await db.from('system_alerts').update({ status: 'acknowledged' }).eq('id', alertId);
    } catch (ignore) { }
    const all = readSystemAlerts();
    const idx = all.findIndex(a => a.id === alertId);
    if (idx !== -1) {
      all[idx].status = 'acknowledged';
      writeSystemAlerts(all);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/system-alerts/:id/resolve', auth, admin, async (req, res) => {
  try {
    const alertId = req.params.id;
    const now = new Date().toISOString();
    try {
      await db.from('system_alerts').update({ status: 'resolved', resolved_at: now }).eq('id', alertId);
    } catch (ignore) { }
    const all = readSystemAlerts();
    const idx = all.findIndex(a => a.id === alertId);
    if (idx !== -1) {
      all[idx].status = 'resolved';
      all[idx].resolved_at = now;
      writeSystemAlerts(all);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/system-alerts/clear-resolved', auth, admin, async (req, res) => {
  try {
    try {
      await db.from('system_alerts').delete().eq('status', 'resolved');
    } catch (ignore) { }
    const all = readSystemAlerts().filter(a => a.status !== 'resolved');
    writeSystemAlerts(all);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/system-alerts/test', auth, admin, async (req, res) => {
  try {
    const { priority = 'HIGH', title = 'ทดสอบระบบแจ้งเตือน Smart Parking', message = 'ข้อความทดสอบการแจ้งเตือนและการส่ง LINE แจ้งเตือนแอดมิน' } = req.body;
    const result = await dispatchSystemAlert({
      priority,
      sourceType: 'system',
      title: String(title).trim(),
      message: String(message).trim()
    });
    res.json({ ok: true, alert: result });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ─── USER EMERGENCY REPORT (รายงานปัญหาฉุกเฉิน / ไม้กั้นติดขัด) ───
app.post('/api/user/emergency-report', auth, async (req, res) => {
  try {
    const { slotId, deviceId, problemType, description, licensePlate } = req.body;
    if (!slotId) return res.status(400).json({ error: 'กรุณาระบุช่องจอดที่พบปัญหา' });

    const u = await userById(req.user.id);
    const probType = String(problemType || 'ไม้กั้นมีปัญหา / ฉุกเฉิน').trim();
    const desc = String(description || '').trim();
    const plate = String(licensePlate || '').trim();

    const title = ` แจ้งปัญหาฉุกเฉิน: ช่อง ${slotId} (${probType})`;
    const detailParts = [
      `ผู้ใช้: ${u?.name || 'User'} (${u?.username || '-'})`,
      plate ? `ทะเบียน: ${plate}` : null,
      `ปัญหา: ${probType}`,
      desc ? `รายละเอียด: ${desc}` : null,
    ].filter(Boolean);

    const message = detailParts.join(' · ');

    const alert = await dispatchSystemAlert({
      priority: 'CRITICAL',
      sourceType: 'user_emergency',
      deviceId: deviceId || null,
      slotId: slotId,
      title,
      message,
    });

    res.json({
      ok: true,
      alert,
      message: 'ส่งรายงานฉุกเฉินถึงผู้ดูแลระบบและแจ้งเตือนเข้า LINE เรียบร้อยแล้ว'
    });
  } catch (e) {
    console.error('[emergency-report error]', e);
    res.status(500).json({ error: `ส่งรายงานไม่สำเร็จ: ${e.message}` });
  }
});


// ─── IoT: Batch Telemetry จาก ESP32 Controller (esp32-f1-left, esp32-f1-right, esp32-f2-left, esp32-f2-right) ───
// Body: { device_id: string, slots: [{ slot_id: string, distance_cm?: number, occupied: boolean, status?: string, stale?: boolean }] }
// Response: { ok: true, barriers: [{ slot_id: string, gate_open: boolean }], thresholds: [{ slot_id: string, enter_cm: number, exit_cm: number }] }
async function processBatchTelemetry(deviceId, slotReadings) {
  const now = new Date().toISOString();
  const barrierCommands = [];

  await Promise.all(
    slotReadings.map(async (reading) => {
      const slotId = reading.slot_id || reading.slotId;
      if (!slotId) return;

      const isOnline = !reading.stale;
      const isOccupied = Boolean(reading.occupied);

      if (typeof reading.distance_cm === 'number' && !isNaN(reading.distance_cm)) {
        liveDistances[slotId] = Math.round(reading.distance_cm * 10) / 10;
      }

      // 1. อัปเดตสถานะเซ็นเซอร์ประจำช่องจอด (online/offline, occupied, distance_cm)
      const sensorPatch = {
        presence: isOccupied ? 'occupied' : 'empty',
        car_present: isOccupied,
        status: isOnline ? 'online' : 'offline',
        updated_at: now,
      };
      if (liveDistances[slotId] !== undefined) {
        sensorPatch.distance_cm = liveDistances[slotId];
      }

      const sensorUpdate = (async () => {
        try {
          const { error } = await db.from('devices').update(sensorPatch).eq('type', 'sensor').eq('linked_slot', slotId);
          if (error && error.message && error.message.includes('distance_cm')) {
            delete sensorPatch.distance_cm;
            await db.from('devices').update(sensorPatch).eq('type', 'sensor').eq('linked_slot', slotId);
          }
        } catch (e) {
          console.warn('[telemetry sensor update warning]', e.message);
        }
      })();

      // 2. อัปเดตสถานะไม้กั้นประจำช่องจอดให้ online พร้อมรับคำสั่ง
      const barrierUpdate = db
        .from('devices')
        .update({
          status: isOnline ? 'online' : 'offline',
          updated_at: now,
        })
        .eq('type', 'barrier')
        .eq('linked_slot', slotId);

      // 3. ดึงสถานะไม้กั้นปัจจุบันเพื่อส่งกลับไปยัง ESP32
      const barrierQuery = db
        .from('devices')
        .select('state')
        .eq('type', 'barrier')
        .eq('linked_slot', slotId)
        .maybeSingle();

      const [, , { data: barrier }] = await Promise.all([
        sensorUpdate,
        barrierUpdate,
        barrierQuery,
      ]);

      let gateOpen = barrier?.state === 'open';

      // จัดการสถานะการเข้าจอดและการออกจากช่องจอดแบบเรียลไทม์
      if (isOccupied) {
        // เมื่อตรวจพบรถในช่องจอด: ยืนยันการเข้าจอดและปรับสถานะการจองเป็น active ทันที
        await db.from('bookings')
          .update({
            status: 'active',
            entry_verified: true,
            entry_time: now,
          })
          .eq('slot_id', slotId)
          .eq('status', 'pending');
      } else {
        // เมื่อช่องจอดว่าง (เซ็นเซอร์ตรวจไม่พบรถ):
        const { data: activeBooking } = await db.from('bookings')
          .select('*')
          .eq('slot_id', slotId)
          .in('status', ['pending', 'active'])
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (activeBooking) {
          // 1. ถ้ารถเคยเข้าจอดแล้ว (active หรือ entry_verified) และออกจากช่องจอดแล้ว -> จบการจอดทันที ปิดไม้กั้น และตัดการควบคุม
          const isDeparting = activeBooking.status === 'active' || activeBooking.entry_verified;
          if (isDeparting) {
            gateOpen = false;
            await db.from('devices').update({ state: 'closed', updated_at: now }).eq('type', 'barrier').eq('linked_slot', slotId);
            await finishBooking(activeBooking, 'sensor-exit');
          } else if (gateOpen) {
            // 2. กรณีการจองยังเป็น pending แต่ไม้กั้นเปิดค้างไว้เกิน 20 วินาทีและตรวจไม่พบรถ -> ปิดไม้กั้นและจบการจอด
            const barrierOpenTime = barrier?.updated_at ? new Date(barrier.updated_at).getTime() : 0;
            const openDurationSec = (Date.now() - barrierOpenTime) / 1000;
            if (openDurationSec > 20) {
              gateOpen = false;
              await db.from('devices').update({ state: 'closed', updated_at: now }).eq('type', 'barrier').eq('linked_slot', slotId);
              await finishBooking(activeBooking, 'sensor-exit');
            }
          }
        } else if (gateOpen) {
          // 3. หากไม่มีการจองค้างอยู่ และช่องว่าง ไม้กั้นต้องอยู่ในสถานะปิดเสมอ
          gateOpen = false;
          await db.from('devices').update({ state: 'closed', updated_at: now }).eq('type', 'barrier').eq('linked_slot', slotId);
        }
      }

      if (barrier) {
        barrierCommands.push({
          slot_id: slotId,
          gate_open: gateOpen,
        });
      }
    })
  );

  // เรียงลำดับคำสั่งไม้กั้นตามรหัสช่องจอด
  barrierCommands.sort((a, b) => String(a.slot_id).localeCompare(String(b.slot_id)));

  // สั่ง lifecycle ให้ตรวจสอบสถานะการจองทันทีที่มีรถเข้า/ออก
  lifecycle().catch((err) => console.error('[batch-telemetry lifecycle error]', err));

  // สร้างรายการเกณฑ์ระยะเซ็นเซอร์ (thresholds) ของแต่ละช่องจอดส่งกลับไปให้ ESP32
  const slotsMeta = readSlotsMeta();
  const allSlotIds = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6'];
  const thresholds = allSlotIds.map(sId => ({
    slot_id: sId,
    enter_cm: Number(slotsMeta[sId]?.sensor_enter_cm ?? 9.0),
    exit_cm: Number(slotsMeta[sId]?.sensor_exit_cm ?? 11.0)
  }));

  return { barriers: barrierCommands, thresholds };
}

app.post('/api/iot/batch-telemetry', async (req, res) => {
  try {
    const { device_id, deviceId, slots: slotReadings } = req.body;
    const id = device_id || deviceId;
    if (!id || !Array.isArray(slotReadings)) {
      return res.status(400).json({ error: 'device_id และ slots array จำเป็น' });
    }
    const result = await processBatchTelemetry(id, slotReadings);
    res.json({ ok: true, barriers: result.barriers, thresholds: result.thresholds });
  } catch (e) {
    console.error('[iot/batch-telemetry]', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/iot/telemetry', async (req, res) => {
  try {
    const id = String(req.body.device_id || req.body.deviceId || '').trim();
    const slots = req.body.slots;
    if (!id || !Array.isArray(slots)) {
      return res.status(400).json({ error: 'device_id และ slots array จำเป็นต้องระบุ' });
    }
    const result = await processBatchTelemetry(id, slots);
    res.json({ ok: true, barriers: result.barriers, thresholds: result.thresholds });
  } catch (e) {
    console.error('[iot telemetry]', e);
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/iot/sensors/presence', async (req, res) => {
  try {
    const { deviceId, device_id, presence, carPresent, car_present } = req.body;
    const devId = deviceId || device_id;
    const isOccupied = typeof carPresent === 'boolean' ? carPresent : (typeof car_present === 'boolean' ? car_present : presence === 'occupied');
    const { data, error } = await db
      .from('devices')
      .update({
        presence: isOccupied ? 'occupied' : 'empty',
        car_present: isOccupied,
        status: 'online',
        updated_at: new Date().toISOString(),
      })
      .eq('type', 'sensor')
      .or(`id.eq.${devId},linked_slot.eq.${devId}`)
      .select('*')
      .maybeSingle();

    if (error) return res.status(400).json({ error: error.message });
    lifecycle().catch(() => { });
    res.json(data || { ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/iot/barriers/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const { data, error } = await db
      .from('devices')
      .select('id,state,status,linked_slot')
      .eq('type', 'barrier')
      .or(`id.eq.${id},linked_slot.eq.${id}`)
      .maybeSingle();

    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'ไม่พบอุปกรณ์ไม้กั้น' });
    await db.from('devices').update({ status: 'online', updated_at: new Date().toISOString() }).eq('id', data.id);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/iot/barriers/status', async (req, res) => {
  try {
    const { deviceId, device_id, state } = req.body;
    const id = deviceId || device_id;
    const { data, error } = await db
      .from('devices')
      .update({ state, status: 'online', updated_at: new Date().toISOString() })
      .eq('type', 'barrier')
      .or(`id.eq.${id},linked_slot.eq.${id}`)
      .select('*')
      .maybeSingle();

    if (error) return res.status(400).json({ error: error.message });
    res.json(data || { ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/credit-requests', auth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    const reason = String(req.body.reason || '').trim() || 'ขอเติมเครดิต';
    if (!Number.isFinite(amount) || amount < 10) return res.status(400).json({ error: 'กรุณาระบุจำนวนเงินอย่างน้อย 10 บาท' });
    if (amount > 5000) return res.status(400).json({ error: 'เติมเครดิตได้ไม่เกินครั้งละ 5,000 บาท' });
    if (amount % 10 !== 0) return res.status(400).json({ error: 'จำนวนเงินต้องเพิ่มทีละ 10 บาท' });
    const { data, error } = await db.from('credit_requests').insert({ id: id(), user_id: req.user.id, type: 'add', amount, reason, status: 'pending' }).select('*').single();
    if (error) throw error;
    res.json(data);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/admin/users/:id/credit', auth, admin, async (req, res) => {
  try {
    const type = req.body.type === 'reduce' ? 'reduce' : 'add';
    const amount = Number(req.body.amount);
    const reason = String(req.body.reason || 'ปรับเครดิตโดยผู้ดูแล').trim();
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'จำนวนเงินไม่ถูกต้อง' });
    const u = await userById(req.params.id);
    if (!u) return res.status(404).json({ error: 'ไม่พบผู้ใช้' });
    if (type === 'reduce' && Number(u.credit) < amount) return res.status(400).json({ error: 'เครดิตผู้ใช้ไม่เพียงพอ' });
    await credit(u.id, type, amount, reason);
    const updated = await userById(u.id);
    if (updated?.line_user_id) {
      const adjustMsg = [
        type === 'add' ? '➕ เพิ่มเครดิตโดยผู้ดูแลระบบ' : '➖ หักเครดิตโดยผู้ดูแลระบบ',
        '━━━━━━━━━━━━━━━━━━━',
        `💵 จำนวนเงิน: ${type === 'add' ? '+' : '-'}฿${amount.toLocaleString('th-TH')}`,
        `💬 เหตุผล: ${reason}`,
        `💳 เครดิตคงเหลือ: ฿${Number(updated.credit || 0).toLocaleString('th-TH')}`
      ].join('\n');
      await pushLine(updated.line_user_id, adjustMsg);
    }
    res.json({ ok: true, user: updated });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/admin/credit-requests/:id/:action', auth, admin, async (req, res) => {
  try {
    const action = req.params.action;
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'action ไม่ถูกต้อง' });
    const { data: r, error } = await db.from('credit_requests').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!r || r.status !== 'pending') return res.status(400).json({ error: 'คำขอนี้ถูกดำเนินการไปแล้ว' });
    if (action === 'approve') {
      await credit(r.user_id, r.type, Number(r.amount), `อนุมัติคำขอเติมเครดิต: ${r.reason}`);
    }
    await db.from('credit_requests').update({ status: action === 'approve' ? 'approved' : 'rejected', reviewed_by: req.user.id, reviewed_at: new Date().toISOString() }).eq('id', r.id);
    const u = await userById(r.user_id);
    if (u?.line_user_id) {
      const reviewMsg = action === 'approve'
        ? [
          '✅ คำขอเติมเครดิตได้รับการอนุมัติแล้ว!',
          '━━━━━━━━━━━━━━━━━━━',
          `💵 ยอดเงินที่เติม: +฿${Number(r.amount).toLocaleString('th-TH')}`,
          `💬 รายละเอียด: ${r.reason || 'เติมเครดิต'}`,
          `💳 เครดิตคงเหลือปัจจุบัน: ฿${Number(u.credit || 0).toLocaleString('th-TH')}`,
          '━━━━━━━━━━━━━━━━━━━',
          '🎉 สามารถนำเครดิตไปใช้จองที่จอดรถได้ทันที'
        ].join('\n')
        : [
          '❌ คำขอเติมเครดิตไม่ผ่านการอนุมัติ',
          '━━━━━━━━━━━━━━━━━━━',
          `💵 ยอดเงิน: ฿${Number(r.amount).toLocaleString('th-TH')}`,
          `💬 รายละเอียด: ${r.reason || '-'}`,
          '━━━━━━━━━━━━━━━━━━━',
          'ℹ️ กรุณาตรวจสอบหลักฐานการโอน หรือติดต่อผู้ดูแลระบบ'
        ].join('\n');
      await pushLine(u.line_user_id, reviewMsg);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Ported from Vercel Supabase Edge Functions
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/internal/notify-expiring
// Mirrors notify-expiring-bookings Edge Function — triggered by node-cron
// or manually (e.g., pg_cron via pg_net). Checks pending/active bookings
// and sends LINE reminders / auto-completes expired ones.
app.post('/api/internal/notify-expiring', async (req, res) => {
  // optional internal key guard
  const internalKey = process.env.INTERNAL_KEY;
  if (internalKey && req.headers['x-internal-key'] !== internalKey)
    return res.status(401).json({ error: 'unauthorized' });
  try {
    const now = new Date();
    const { data: bookings, error } = await db.from('bookings')
      .select('id,slot_id,user_id,date,time,duration,amount,notify_before_min,notified,status')
      .in('status', ['pending', 'active']);
    if (error) throw error;
    let checked = 0, reminded = 0, completed = 0;
    for (const b of bookings || []) {
      checked++;
      const start = thaiDateTime(b.date, b.time);
      const end = new Date(start.getTime() + Number(b.duration) * 3600000);
      const minutesLeft = (end - now) / 60000;
      const { data: u } = await db.from('users').select('line_user_id,name').eq('id', b.user_id).maybeSingle();
      if (minutesLeft <= 0) {
        // booking expired -> auto-complete
        const result = await finishBooking(b, 'auto-expire');
        if (!result.alreadyFinalized) completed++;
        continue;
      }
      if (minutesLeft <= Number(b.notify_before_min || 15) && !b.notified) {
        if (b.status === 'pending') await db.from('bookings').update({ status: 'active' }).eq('id', b.id);
        if (u?.line_user_id) {
          const ok = await pushLine(u.line_user_id,
            `⚠️ แจ้งเตือน: การจองช่องจอด ${b.slot_id} จะสิ้นสุดใน ${Math.ceil(minutesLeft)} นาที กรุณาเตรียมออกจากที่จอดรถ`
          );
          if (ok) reminded++;
        }
        await db.from('bookings').update({ notified: true }).eq('id', b.id);
      } else if (b.status === 'pending' && start <= now) {
        await db.from('bookings').update({ status: 'active' }).eq('id', b.id);
      }
    }
    res.json({ checked, reminded, completed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/bookings/:id/send-summary
// Mirrors send-booking-summary Edge Function — called by frontend right
// after user taps "สิ้นสุดการจอดรถ" to send a LINE summary immediately.
app.post('/api/bookings/:id/send-summary', auth, async (req, res) => {
  try {
    const { data: b, error } = await db.from('bookings')
      .select('id,slot_id,user_id,date,time,duration,amount,status,license_plate,vehicle_type')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error || !b) return res.status(404).json({ error: 'ไม่พบการจอง' });
    if (b.user_id !== req.user.id && req.user.role !== 'admin')
      return res.status(403).json({ error: 'ไม่มีสิทธิ์' });
    const start = thaiDateTime(b.date, b.time);
    const actualMinutes = Math.max(0, Math.round((Date.now() - start) / 60000));
    const label = actualMinutes >= 60
      ? `${Math.floor(actualMinutes / 60)} ชม. ${actualMinutes % 60} นาที`
      : `${actualMinutes} นาที`;
    const u = await userById(b.user_id);
    let lineSent = false;
    if (u?.line_user_id) {
      const sumMsg = [
        '🧾 [สลิปสรุปการจอดรถ]',
        '━━━━━━━━━━━━━━━━━━━',
        `🅿️ ช่องจอด: ${b.slot_id}`,
        ...(b.license_plate ? [`🚗 ยานพาหนะ: ${b.license_plate}${b.vehicle_type ? ` (${b.vehicle_type})` : ''}`] : []),
        `⏱️ ระยะเวลาจอดจริง: ${label}`,
        `💰 ค่าบริการ: ฿${Number(b.amount).toLocaleString('th-TH')}`,
        '━━━━━━━━━━━━━━━━━━━',
        '🙏 ขอบคุณที่ใช้บริการ Smart Parking ครับ'
      ].join('\n');
      lineSent = await pushLine(u.line_user_id, sumMsg);
    }
    res.json({ ok: true, lineSent, actualMinutes });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/line/webhook', async (req, res) => {
  res.sendStatus(200); const sig = req.headers['x-line-signature'] || ''; const raw = req.rawBody || Buffer.from(JSON.stringify(req.body)); if (process.env.LINE_CHANNEL_SECRET) { const h = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET).update(raw).digest('base64'); if (h !== sig) return; } for (const e of req.body.events || []) {
    if (e.type === 'message' && e.message?.type === 'text') {
      const code = e.message.text.trim().toUpperCase(); const { data: u } = await db.from('users').select('id,name').eq('line_link_code', code).maybeSingle(); if (u) {
        await db.from('users').update({ line_user_id: null }).eq('line_user_id', e.source.userId); await db.from('users').update({ line_user_id: e.source.userId }).eq('id', u.id); const webMsg = [
          '🎉 เชื่อมต่อบัญชีสำเร็จ!',
          '━━━━━━━━━━━━━━━━━━━',
          `👤 บัญชีผู้ใช้: ${u.name}`,
          '✅ คุณจะได้รับการแจ้งเตือนผ่านบอทนี้เรียบร้อยแล้ว'
        ].join('\n');
        await pushLine(e.source.userId, webMsg);
      }
    }
  }
});
app.use((error, _req, res, _next) => { console.error('[express]', error); res.status(500).json({ error: 'เกิดข้อผิดพลาดภายใน Backend' }); });
cron.schedule('* * * * *', () => lifecycle());
app.listen(Number(process.env.PORT || 3000), () => console.log(`Backend listening on ${process.env.PORT || 3000}`));

