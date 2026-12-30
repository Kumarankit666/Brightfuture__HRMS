import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pool, initDb } from './db.js';

const app = express();

const allowedOrigins = [
  'https://brightfuture-hrms.vercel.app'
];

app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false,
  optionsSuccessStatus: 204
}));

app.options(/.*/, cors());

app.use(express.json({ limit: '30mb' }));

const PORT = Number(process.env.PORT || process.env.API_PORT || 3001);
const SECRET = process.env.JWT_SECRET;
if (!SECRET) throw new Error('JWT_SECRET is missing in .env');

const q = (sql, params = []) => pool.query(sql, params);
const ok = data => ({ success: true, data });
const fail = (res, status, error) => res.status(status).json({ success: false, error });
const isAdmin = u => u?.role === 'ADMIN';
const isManager = u => u?.role === 'MANAGER';
const clean = v => String(v ?? '').trim();
const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const tokenFor = u => jwt.sign({
  username: u.username,
  role: u.role,
  employeeCode: u.employee_code || null
}, SECRET, { expiresIn: '8h' });

function requireAdmin(user) {
  if (!isAdmin(user)) {
    const e = new Error('Admin access required');
    e.status = 403;
    throw e;
  }
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function dateOnly(d) {
  // PostgreSQL DATE values may arrive as YYYY-MM-DD strings or UTC-midnight Date objects.
  // Preserve date-only strings and never shift a calendar date through the host timezone.
  if (typeof d === 'string') {
    const m = d.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  if (d instanceof Date && !Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  const value = String(d ?? '').trim();
  const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const parsed = new Date(d);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
}
function monthRange(month) {
  if (!/^\d{4}-\d{2}$/.test(month || '')) throw new Error('Invalid salary month. Use YYYY-MM.');
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1, 25));
  const start = new Date(Date.UTC(y, m - 2, 26));
  return { start: dateOnly(start), end: dateOnly(end) };
}
function salaryCycleKeyForDate(value) {
  const d = dateOnly(value);
  if (!d) return '';
  const [year, month, day] = d.split('-').map(Number);
  let y = year, m = month;
  if (day >= 26) { m += 1; if (m > 12) { m = 1; y += 1; } }
  return `${y}-${String(m).padStart(2, '0')}`;
}
function salaryCycleBounds(key) {
  if (!/^\d{4}-\d{2}$/.test(key || '')) throw new Error('Invalid salary cycle month');
  const [y,m] = key.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 2, 26)).toISOString().slice(0,10);
  const end = new Date(Date.UTC(y, m - 1, 25)).toISOString().slice(0,10);
  return { start, end };
}

function indiaToday() {
  // Build YYYY-MM-DD from timezone parts; avoids locale-dependent date strings.
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const get = type => parts.find(x => x.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function parseAttendanceDate(value) {
  if (value === null || value === undefined || value === '') return '';
  // Excel serial date support (including CSV files exported from Excel).
  if (typeof value === 'number' && Number.isFinite(value) && value > 1 && value < 100000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  const s = clean(value);
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
  if (m) return validDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[ T].*)?$/);
  if (m) return validDateParts(Number(m[3]), Number(m[2]), Number(m[1]));
  m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3,})[- ](\d{2,4})$/);
  if (m) {
    const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const mm = months.indexOf(m[2].slice(0,3).toLowerCase()) + 1;
    let yy = Number(m[3]); if (yy < 100) yy += yy >= 70 ? 1900 : 2000;
    if (mm) return validDateParts(yy, mm, Number(m[1]));
  }
  return '';
}
function validDateParts(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return '';
  return d.toISOString().slice(0, 10);
}
function parseAttendanceTime(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && value >= 0 && value < 1) {
    const seconds = Math.round(value * 86400), h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), sec = seconds % 60;
    return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
  }
  const s = clean(value);
  if (/^0?\.\d+$/.test(s) && Number(s) < 1) { const seconds=Math.round(Number(s)*86400),h=Math.floor(seconds/3600),m=Math.floor((seconds%3600)/60),sec=seconds%60; return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`; }
  let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!m) return '';
  let h = Number(m[1]), minute = Number(m[2]), sec = Number(m[3] || 0), ap = (m[4] || '').toUpperCase();
  if (minute > 59 || sec > 59 || h > 23 || (ap && (h < 1 || h > 12))) return '';
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return `${String(h).padStart(2,'0')}:${String(minute).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
}
async function isAttendanceFrozen(employeeCode) {
  const r = await q(`SELECT is_frozen FROM attendance_freezes WHERE employee_code=$1`, [employeeCode]);
  return Boolean(r.rows[0]?.is_frozen);
}
function capAtToday(date) { return date > indiaToday() ? indiaToday() : date; }
function daysInclusive(a, b) {
  return Math.floor((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000) + 1;
}
async function audit(username, action, details = {}) {
  await q('INSERT INTO audit_logs(username, action, details) VALUES($1,$2,$3::jsonb)',
    [username || null, action, JSON.stringify(details)]);
}
async function notify(employeeCode, type, message) {
  await q(`INSERT INTO notifications(employee_code,notification_type,message)
           VALUES($1,$2,$3)`, [employeeCode || null, type, message]);
}
async function notifyApproverForEmployee(employeeCode, type, message) {
  const manager = await q(`SELECT r.manager_employee_code FROM employee_reporting r
    JOIN employees m ON m.employee_code=r.manager_employee_code AND m.active=true
    WHERE r.employee_code=$1 LIMIT 1`, [employeeCode]);
  if (manager.rowCount) {
    await notify(manager.rows[0].manager_employee_code, type, message);
    return 'MANAGER';
  }
  await notify(null, type, message);
  return 'ADMIN';
}
async function employeeName(code) {
  const r = await q('SELECT employee_name FROM employees WHERE employee_code=$1', [code]);
  return r.rows[0]?.employee_name || code;
}
async function ensureEmployee(code) {
  const r = await q('SELECT employee_code FROM employees WHERE employee_code=$1 AND active=true', [code]);
  if (!r.rowCount) {
    const e = new Error('Employee not found or inactive');
    e.status = 404;
    throw e;
  }
}
function authFromRequest(req) {
  const header = req.headers.authorization || '';
  const bearer = header.replace(/^Bearer\s+/i, '');
  const token = bearer || clean(req.body?.payload?.token || req.body?.token);
  if (!token) throw Object.assign(new Error('Please login again.'), { status: 401 });
  try { return jwt.verify(token, SECRET); }
  catch { throw Object.assign(new Error('Session expired. Please login again.'), { status: 401 }); }
}

async function getPunchDays(employeeCode, start, end) {
  // Pair each IN with the next OUT, including overnight shifts. The work date belongs to the IN punch.
  const r = await q(`
    WITH ordered AS (
      SELECT (punched_at AT TIME ZONE 'Asia/Kolkata')::date AS punch_date,
        punch_type,punched_at,
        LEAD(punch_type) OVER (ORDER BY punched_at,id) AS next_type,
        LEAD(punched_at) OVER (ORDER BY punched_at,id) AS next_at
      FROM attendance_punches
      WHERE employee_code=$1
        AND (punched_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND ($3::date + 1)
    ), daily AS (
      SELECT punch_date AS d,
        MIN(punched_at) FILTER (WHERE punch_type='IN') AS check_in,
        MAX(next_at) FILTER (WHERE punch_type='IN' AND next_type='OUT') AS check_out,
        COALESCE(SUM(EXTRACT(EPOCH FROM (next_at-punched_at))/3600)
          FILTER (WHERE punch_type='IN' AND next_type='OUT'),0) AS hours
      FROM ordered
      WHERE punch_date BETWEEN $2::date AND $3::date
      GROUP BY punch_date
    ), events AS (
      SELECT d,json_agg(json_build_object('type',event_type,'time',to_char(event_at AT TIME ZONE 'Asia/Kolkata','HH24:MI:SS')) ORDER BY event_at) AS punch_events
      FROM (
        SELECT punch_date AS d,punched_at AS event_at,'IN' AS event_type
        FROM ordered WHERE punch_type='IN' AND punch_date BETWEEN $2::date AND $3::date
        UNION ALL
        SELECT punch_date AS d,next_at AS event_at,'OUT' AS event_type
        FROM ordered WHERE punch_type='IN' AND next_type='OUT' AND punch_date BETWEEN $2::date AND $3::date
      ) ev GROUP BY d
    )
    SELECT daily.d,daily.check_in,daily.check_out,daily.hours,COALESCE(events.punch_events,'[]'::json) AS punch_events
    FROM daily LEFT JOIN events USING(d) ORDER BY daily.d`, [employeeCode, start, end]);
  return r.rows;
}

async function calculatePaidDays(employeeCode, month, options = {}) {
  const cycle = monthRange(month);
  const start = cycle.start;
  const end = options.tillDate ? capAtToday(cycle.end) : cycle.end;
  if (end < start) return { start, end, totalDays: 0, paidDays: 0, present: 0, half: 0, approvedLeave: 0, weekOff: 0, compBalance: 0, daily: [] };
  const totalDays = daysInclusive(start, end);
  const punches = await getPunchDays(employeeCode, start, end);
  // Attendance Dump is a daily roster: a row with blank IN/OUT is an actual absence,
  // while a date with no source row is not yet reported and must not become Absent.
  const dumpRows = await q(`SELECT attendance_date FROM attendance_dump_days
    WHERE employee_code=$1 AND attendance_date BETWEEN $2::date AND $3::date`, [employeeCode, start, end]);
  const sourceDates = new Set(dumpRows.rows.map(x => dateOnly(x.attendance_date)));
  const attendance = new Map();
  // Attendance Dump is the authoritative source. Punches without a matching
  // employee/date row in the dump must not create Present or Half Day records.
  for (const row of punches) {
    const day = dateOnly(row.d);
    if (!sourceDates.has(day)) continue;
    const hours = num(row.hours, 0);
    attendance.set(day, { hours, inTime: row.check_in, outTime: row.check_out, punchEvents: row.punch_events || [] });
  }
  const leaves = await q(`
    SELECT from_date,to_date,leave_type FROM leave_requests
    WHERE employee_code=$1 AND status ILIKE 'approved'
      AND to_date >= $2::date AND from_date <= $3::date`, [employeeCode, start, end]);
  const weekoffs = await q(`
    SELECT week_off_day,effective_from FROM weekoff_master
    WHERE employee_code=$1 AND active=true AND effective_from <= $2::date
    ORDER BY effective_from ASC,id ASC`, [employeeCode, end]);
  // Comp-Off balance is a leave entitlement, not an attendance day.
  // Approved Comp-Off leave is already counted through leave_requests above.
  let present = 0, half = 0, approvedLeave = 0, weekOff = 0;
  const daily = [];
  for (let dt = new Date(start + 'T00:00:00Z'); dt <= new Date(end + 'T00:00:00Z'); dt.setUTCDate(dt.getUTCDate() + 1)) {
    const d = dateOnly(dt);
    const punch = attendance.get(d);
    const weekday = dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    const leave = leaves.rows.find(x => d >= dateOnly(x.from_date) && d <= dateOnly(x.to_date));
    let status = (sourceDates.has(d) && d <= indiaToday()) ? 'Absent' : 'Not Marked', paid = 0;
    if (punch && punch.hours >= 9) { status = 'Present'; paid = 1; present++; }
    else if (punch && punch.hours > 4.3) { status = 'Half Day'; paid = 0.5; half++; }
    else if (leave) { status = leave.leave_type || 'Leave'; paid = 1; approvedLeave++; }
    else {
      const applicableWeekOff = weekoffs.rows.filter(x => dateOnly(x.effective_from) <= d).at(-1);
      const weekOffDay = applicableWeekOff?.week_off_day || '';
      if (weekOffDay && weekday.toLowerCase() === String(weekOffDay).toLowerCase()) { status = 'Week Off'; paid = 1; weekOff++; }
    }
    daily.push({
      date: d,
      inTime: punch?.inTime ? new Date(punch.inTime).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '-',
      outTime: punch?.outTime ? new Date(punch.outTime).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '-',
      hours: punch ? Number(punch.hours.toFixed(2)) : 0,
      punchEvents: punch?.punchEvents || [],
      status,
      paid,
      isApprovedLeave: Boolean(leave) && !(punch && punch.hours > 4.3)
    });
  }
  const compBalance = 0;
  const paidDays = Math.min(totalDays, daily.reduce((s, x) => s + x.paid, 0));
  return { start, end, totalDays, paidDays, present, half, approvedLeave, weekOff, compBalance, daily };
}






async function processEarnedLeaveCredits() {
  const today = indiaToday();

  const result = await q(`
    INSERT INTO earned_leave_ledger
      (employee_code, credit_date, credit, remarks)

    SELECT
      e.employee_code,
      months.month_start::date,

      CASE
        WHEN months.month_start::date =
             date_trunc('month', e.joining_date)::date
         AND EXTRACT(DAY FROM e.joining_date) BETWEEN 11 AND 25
        THEN 1
        ELSE 2
      END,

      CASE
        WHEN months.month_start::date =
             date_trunc('month', e.joining_date)::date
         AND EXTRACT(DAY FROM e.joining_date) BETWEEN 11 AND 25
        THEN 'Joining cycle EL credit (1 EL)'
        ELSE 'Automatic monthly EL credit (2 EL)'
      END

    FROM employees e

    CROSS JOIN LATERAL generate_series(
      GREATEST(
        DATE '2027-01-01',
        CASE
          WHEN EXTRACT(DAY FROM e.joining_date) >= 26
          THEN (date_trunc('month', e.joining_date) + INTERVAL '1 month')::date
          ELSE date_trunc('month', e.joining_date)::date
        END
      ),
      date_trunc('month', $1::date)::date,
      INTERVAL '1 month'
    ) AS months(month_start)

    WHERE e.active = TRUE
      AND e.joining_date IS NOT NULL
      AND e.joining_date::date <= $1::date

    ON CONFLICT(employee_code, credit_date) DO NOTHING

    RETURNING id
  `, [today]);

  return result.rowCount;
}




async function processPendingCompOff() {
  const today = indiaToday();

  // Only completed dates are evaluated; today's shift may not be finished.
  const datesResult = await q(`
    SELECT DISTINCT
      ap.employee_code,
      (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date AS worked_date
    FROM attendance_punches ap
    JOIN employees e ON e.employee_code=ap.employee_code
    WHERE e.active=TRUE
      AND (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date >= DATE '2027-01-01'
      AND (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date <= $1::date
      AND ap.punch_type IN ('IN','OUT')
    ORDER BY worked_date, ap.employee_code
  `, [today]);

  let processed = 0;

  for (const item of datesResult.rows) {
    const code = item.employee_code;
    const workedDate = dateOnly(item.worked_date);

    const schedule = await q(`
      SELECT week_off_day
      FROM weekoff_master
      WHERE employee_code=$1
        AND active=TRUE
        AND effective_from <= $2::date
      ORDER BY effective_from DESC, id DESC
      LIMIT 1
    `, [code, workedDate]);

    if (!schedule.rowCount) continue;

    const weekday = new Date(workedDate + 'T00:00:00Z')
      .toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });

    if (weekday.toLowerCase() !==
        String(schedule.rows[0].week_off_day).toLowerCase()) continue;

    const punchDays = await getPunchDays(code, workedDate, workedDate);
    const day = punchDays.find(x => dateOnly(x.d) === workedDate);

    // Require a complete paired IN/OUT and at least 8 working hours.
    if (!day || !day.check_in || !day.check_out || num(day.hours) < 8) continue;

    const inserted = await q(`
      INSERT INTO compoff_requests(employee_code,worked_date,credit,status)
      VALUES($1,$2::date,1,'Pending')
      ON CONFLICT(employee_code,worked_date) DO NOTHING
      RETURNING id
    `, [code, workedDate]);

    if (inserted.rowCount) {
      processed++;
      await notifyApproverForEmployee(code, 'COMPOFF_APPROVAL',
        `Comp-Off approval required for ${await employeeName(code)} (${code}), worked weekly-off date ${workedDate}.`);
      await notify(code,'COMPOFF_PENDING',`Your Comp-Off request for ${workedDate} is pending approval.`);
    }
  }

  // Expire unused credits after their 60-day validity.
  await q(`
    UPDATE compoff_ledger
    SET status='Expired', balance=0
    WHERE status='Active' AND expires_on IS NOT NULL
      AND expires_on < $1::date AND balance > 0
  `, [today]);
  await q(`
    UPDATE compoff_opening_ledger
    SET status='Expired', balance=0
    WHERE status='Active' AND expires_on < $1::date AND balance > 0
  `, [today]);

  return processed;
}

async function processAutomaticLeaveAndCompOff() {
  const earnedLeaveCredits = await processEarnedLeaveCredits();
  const compOffCredits = await processPendingCompOff();

  if (earnedLeaveCredits || compOffCredits) {
    console.log(
      `Automatic leave processing: EL credits=${earnedLeaveCredits}, Comp-Off credits=${compOffCredits}`
    );
  }

  return { earnedLeaveCredits, compOffCredits };
}


async function getDashboard(user) {
  const employeesResult = await q(`
    SELECT e.employee_code AS code, e.employee_name AS name, e.location, e.designation,
      r.manager_employee_code AS "managerCode", me.employee_name AS "managerName",
      COALESCE(w.week_off_day,'Not Set') AS "weekOffDay",
      COALESCE(f.is_frozen,false) AS "attendanceFrozen",
      CASE WHEN e.active THEN 'YES' ELSE 'NO' END AS active
    FROM employees e
    LEFT JOIN LATERAL (SELECT week_off_day FROM weekoff_master wm WHERE wm.employee_code=e.employee_code AND wm.active=true AND wm.effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date ORDER BY wm.effective_from DESC,wm.id DESC LIMIT 1) w ON true
    LEFT JOIN attendance_freezes f ON f.employee_code=e.employee_code
    LEFT JOIN employee_reporting r ON r.employee_code=e.employee_code
    LEFT JOIN employees me ON me.employee_code=r.manager_employee_code
    ORDER BY e.employee_name`);
  const employees = employeesResult.rows.map(e => ({ ...e, configured: false }));
  const leaveResult = await q(`
    SELECT l.request_id::text AS id,l.employee_code AS code,e.employee_name AS name,
      to_char(l.from_date,'YYYY-MM-DD') AS "from",
      to_char(l.to_date,'YYYY-MM-DD') AS "to",
      l.leave_type AS type,l.reason,l.status,l.review_remarks AS remarks
    FROM leave_requests l LEFT JOIN employees e USING(employee_code)
    ORDER BY l.applied_at DESC`);
  const correctionResult = await q(`
    SELECT c.request_id::text AS id,c.employee_code AS code,e.employee_name AS name,
      to_char(c.attendance_date,'YYYY-MM-DD') AS date,
      CASE WHEN c.requested_in_time IS NOT NULL
        THEN to_char(c.requested_in_time AT TIME ZONE 'Asia/Kolkata','HH24:MI:SS')
        ELSE NULL END AS "inTime",
      CASE WHEN c.requested_out_time IS NOT NULL
        THEN to_char(c.requested_out_time AT TIME ZONE 'Asia/Kolkata','HH24:MI:SS')
        ELSE NULL END AS "outTime",
      c.reason,c.status,c.review_remarks AS remarks
    FROM attendance_corrections c LEFT JOIN employees e USING(employee_code)
    ORDER BY c.applied_at DESC`);
  const notificationResult = await q(`
    SELECT id,notification_type AS type,employee_code AS code,message,status,
      to_char(created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') AS date
    FROM notifications
    WHERE ($1::boolean AND employee_code IS NULL) OR (NOT $1::boolean AND employee_code=$2)
    ORDER BY created_at DESC LIMIT 100`, [isAdmin(user), user.employeeCode || null]);

  if (isAdmin(user)) {
    const configured = await q(`SELECT DISTINCT employee_code FROM salary_structure WHERE active=true`);
    const configuredSet = new Set(configured.rows.map(x => x.employee_code));
    employees.forEach(e => e.configured = configuredSet.has(e.code));

    const today = await q(`SELECT to_char((NOW() AT TIME ZONE 'Asia/Kolkata')::date,'YYYY-MM-DD') AS today`);
    const todayDate = today.rows[0].today;
    const todayLeaves = await q(`
      SELECT l.employee_code AS code,e.employee_name AS name,l.leave_type AS type,
        to_char(l.from_date,'YYYY-MM-DD') AS "from",to_char(l.to_date,'YYYY-MM-DD') AS "to"
      FROM leave_requests l JOIN employees e USING(employee_code)
      WHERE e.active=true AND lower(l.status)='approved'
        AND l.from_date <= $1::date AND l.to_date >= $1::date
      ORDER BY e.employee_name`, [todayDate]);
    const todayWeekOffs = await q(`
      SELECT e.employee_code AS code,e.employee_name AS name,e.location,
        w.week_off_day AS weekOffDay
      FROM employees e
      JOIN LATERAL (
        SELECT week_off_day FROM weekoff_master
        WHERE employee_code=e.employee_code AND active=true AND effective_from <= $1::date
        ORDER BY effective_from DESC,id DESC LIMIT 1
      ) w ON true
      WHERE e.active=true
        AND lower(w.week_off_day)=lower(to_char($1::date,'FMDay'))
        AND NOT EXISTS (
          SELECT 1 FROM attendance_punches ap
          WHERE ap.employee_code=e.employee_code
            AND (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date=$1::date
            AND ap.punch_type='IN'
        )
      ORDER BY e.employee_name`, [todayDate]);

    // Today Attendance is counted only from today's uploaded Attendance Dump.
    // If today's dump has not been uploaded, this list and its count stay empty/zero.
    // Punches are joined only to enrich the dump row with available IN/OUT times.
    const todayAttendanceResult = await q(`
      SELECT
        d.employee_code AS code,
        e.employee_name AS name,
        e.location,
        COALESCE(last_punch.punch_type, 'NO PUNCH') AS "punchType",
        COALESCE(to_char(last_punch.punched_at AT TIME ZONE 'Asia/Kolkata','HH12:MI:SS AM'), '-') AS time,
        CASE
          WHEN last_punch.validation_status='ADMIN_CORRECTION' THEN 'Admin Correction'
          WHEN last_punch.geofence_location_id IS NOT NULL THEN 'Geofence'
          WHEN last_punch.id IS NOT NULL THEN 'Manual / Admin Attendance'
          ELSE 'Attendance Dump'
        END AS source,
        last_punch.punched_at AS "punchedAt"
      FROM attendance_dump_days d
      JOIN employees e ON e.employee_code=d.employee_code AND e.active=true
      LEFT JOIN LATERAL (
        SELECT ap.id,ap.punch_type,ap.punched_at,ap.validation_status,ap.geofence_location_id
        FROM attendance_punches ap
        WHERE ap.employee_code=d.employee_code
          AND (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date=d.attendance_date
        ORDER BY ap.punched_at DESC,ap.id DESC LIMIT 1
      ) last_punch ON true
      WHERE d.attendance_date=$1::date
      ORDER BY last_punch.punched_at DESC NULLS LAST,e.employee_name`, [todayDate]);
    const todayAttendance = todayAttendanceResult.rows;
    const todayAttendanceEmployees = todayAttendance.length;


    const geofences = await q(`
      SELECT id,location_name AS name,latitude,longitude,radius_meters AS "radiusM",active
      FROM geofence_locations ORDER BY location_name,id`);
    const geofencePermissions = await q(`
      SELECT id,employee_code AS "employeeCode",geofence_location_id AS "locationId",approved
      FROM employee_geofence_permissions`);

    return {
      role: 'ADMIN', today: todayDate,
      totalEmployees: employees.filter(e => e.active === 'YES').length,
      employees, leaves: leaveResult.rows, corrections: correctionResult.rows,
      notifications: notificationResult.rows,
      todayLeaves: todayLeaves.rows, todayWeekOffs: todayWeekOffs.rows,
      todayAttendance, todayAttendanceEmployees,
      geofences: geofences.rows, geofencePermissions: geofencePermissions.rows
    };
  }

  if (isManager(user)) {
    const code = user.employeeCode;
    const teamResult = await q(`
      SELECT e.employee_code AS code, e.employee_name AS name, e.location, e.designation,
        COALESCE(w.week_off_day,'Not Set') AS "weekOffDay",
        CASE WHEN e.active THEN 'YES' ELSE 'NO' END AS active
      FROM employee_reporting r
      JOIN employees e ON e.employee_code=r.employee_code
      LEFT JOIN LATERAL (
        SELECT week_off_day FROM weekoff_master wm
        WHERE wm.employee_code=e.employee_code AND wm.active=true
          AND wm.effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        ORDER BY wm.effective_from DESC, wm.id DESC LIMIT 1
      ) w ON true
      WHERE r.manager_employee_code=$1 AND e.active=true
      ORDER BY e.employee_name`, [code]);
    const teamCodes = teamResult.rows.map(x => x.code);
    const teamBalancesResult = await q(`
      SELECT e.employee_code AS code,e.employee_name AS name,e.location,
        COALESCE((SELECT lb.opening_balance FROM leave_balance_master lb
          WHERE lb.employee_code=e.employee_code AND lb.leave_type='Earned Leave'
            AND lb.active=true AND lb.effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          ORDER BY lb.effective_from DESC,lb.updated_at DESC LIMIT 1),0)
        + COALESCE((SELECT SUM(el.credit) FROM earned_leave_ledger el
          WHERE el.employee_code=e.employee_code
            AND el.credit_date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date),0) AS "earnedLeave",
        COALESCE((SELECT SUM(x.balance) FROM (
          SELECT cl.balance,cl.expires_on FROM compoff_ledger cl
          WHERE cl.employee_code=e.employee_code AND cl.status='Active'
          UNION ALL
          SELECT ol.balance,ol.expires_on FROM compoff_opening_ledger ol
          WHERE ol.employee_code=e.employee_code AND ol.status='Active'
            AND ol.effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        ) x WHERE x.expires_on IS NULL OR x.expires_on >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date),0) AS "compOff"
      FROM employee_reporting r JOIN employees e ON e.employee_code=r.employee_code
      WHERE r.manager_employee_code=$1 AND e.active=true
      ORDER BY e.employee_name`, [code]);
    const teamLeaves = await q(`
      SELECT l.request_id::text AS id,l.employee_code AS code,e.employee_name AS name,
        to_char(l.from_date,'YYYY-MM-DD') AS "from",to_char(l.to_date,'YYYY-MM-DD') AS "to",
        l.leave_type AS type,l.reason,l.status,l.review_remarks AS remarks
      FROM leave_requests l JOIN employees e USING(employee_code)
      JOIN employee_reporting r ON r.employee_code=l.employee_code
      WHERE r.manager_employee_code=$1 ORDER BY l.applied_at DESC`, [code]);
    const teamCorrections = await q(`
      SELECT c.request_id::text AS id,c.employee_code AS code,e.employee_name AS name,
        to_char(c.attendance_date,'YYYY-MM-DD') AS date,
        to_char(c.requested_in_time,'HH24:MI:SS') AS "inTime",
        to_char(c.requested_out_time,'HH24:MI:SS') AS "outTime",
        c.reason,c.status,c.review_remarks AS remarks
      FROM attendance_corrections c JOIN employees e USING(employee_code)
      JOIN employee_reporting r ON r.employee_code=c.employee_code
      WHERE r.manager_employee_code=$1 ORDER BY c.applied_at DESC`, [code]);
    const today = indiaToday();
    const teamCompOff = await q(`
      SELECT cr.id::text AS id,cr.employee_code AS code,e.employee_name AS name,
        to_char(cr.worked_date,'YYYY-MM-DD') AS "workedDate",cr.credit,cr.status,
        cr.review_remarks AS remarks
      FROM compoff_requests cr JOIN employees e USING(employee_code)
      JOIN employee_reporting r ON r.employee_code=cr.employee_code
      WHERE r.manager_employee_code=$1 ORDER BY cr.created_at DESC`,[code]);
    const teamAttendance = await q(`
      SELECT e.employee_code AS code,e.employee_name AS name,e.location,e.designation,
        COALESCE(w.week_off_day,'Not Set') AS "weekOffDay",
        MIN(ap.punched_at) FILTER (WHERE ap.punch_type='IN') AS in_at,
        MAX(ap.punched_at) FILTER (WHERE ap.punch_type='OUT') AS out_at
      FROM employee_reporting r JOIN employees e ON e.employee_code=r.employee_code
      LEFT JOIN attendance_punches ap ON ap.employee_code=e.employee_code
        AND (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date=$2::date
      LEFT JOIN LATERAL (
        SELECT week_off_day FROM weekoff_master wm
        WHERE wm.employee_code=e.employee_code AND wm.active=true
          AND wm.effective_from <= $2::date
        ORDER BY wm.effective_from DESC,wm.id DESC LIMIT 1
      ) w ON true
      WHERE r.manager_employee_code=$1 AND e.active=true
      GROUP BY e.employee_code,e.employee_name,e.location,e.designation,w.week_off_day ORDER BY e.employee_name`, [code,today]);
    const attendance = teamAttendance.rows.map(x => ({
      ...x,
      inTime: x.in_at ? new Date(x.in_at).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit'}) : '-',
      outTime: x.out_at ? new Date(x.out_at).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit'}) : '-'
    }));
    const notifications = await q(`
      SELECT id,notification_type AS type,employee_code AS code,message,status,
        to_char(created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') AS date
      FROM notifications WHERE employee_code IS NULL OR employee_code=$1
      ORDER BY created_at DESC LIMIT 100`, [code]);
    // Load the manager's own employee dashboard data as well as the team workspace.
    // This keeps personal attendance/leave/Comp-Off/salary data scoped to the manager.
    const personal = await getDashboard({ ...user, role: 'EMPLOYEE' });
    return {
      ...personal,
      role:'MANAGER', employeeCode:code, employeeName:(await employeeName(code)),
      team:teamResult.rows, teamAttendance:attendance, teamBalances:teamBalancesResult.rows,
      teamLeaves:teamLeaves.rows, teamCorrections:teamCorrections.rows, compoffRequests:teamCompOff.rows,
      notifications:notifications.rows, totalTeam:teamResult.rowCount,
      todayPresent:attendance.filter(x=>x.inTime!=='-').length
    };
  }

  const code = user.employeeCode;
  const emp = employees.find(e => e.code === code) || {};
  const todayIndia = indiaToday();
  const availableCyclesResult = await q(`SELECT DISTINCT to_char(CASE WHEN EXTRACT(DAY FROM attendance_date)>=26 THEN (date_trunc('month',attendance_date)+interval '1 month')::date ELSE date_trunc('month',attendance_date)::date END,'YYYY-MM') AS month FROM attendance_dump_days WHERE employee_code=$1 ORDER BY month DESC`, [code]);
  const attendanceMonths = availableCyclesResult.rows.map(x=>x.month);
  const month = attendanceMonths[0] || salaryCycleKeyForDate(todayIndia);
  const todayPunch = await q(`
    SELECT punch_type FROM attendance_punches
    WHERE employee_code=$1
      AND (punched_at AT TIME ZONE 'Asia/Kolkata')::date=(NOW() AT TIME ZONE 'Asia/Kolkata')::date
    ORDER BY punched_at DESC LIMIT 1`, [code]);
  const todayPunchState = todayPunch.rows[0]?.punch_type || null;
  const { start, end } = monthRange(month);
  const paid = await calculatePaidDays(code, month, { tillDate: true });
  // The employee dashboard must use the same salary-cycle status calculation as payroll.
  // Previously it returned raw punch rows without a status field, so Present/Absent cards stayed at zero.
  const attendanceRows = paid.daily.slice().reverse().map(d => ({
    date: d.date, dateKey: d.date,
    inTime: d.inTime, outTime: d.outTime,
    hours: Number(num(d.hours).toFixed(2)), punchEvents: d.punchEvents || [],
    status: d.status, paid: d.paid,
    isApprovedLeave: Boolean(d.isApprovedLeave),
    compOffGenerated: false
  }));
 
  const balances = await q(`
    SELECT DISTINCT ON (leave_type)
      leave_type, opening_balance
    FROM leave_balance_master
    WHERE employee_code = $1
      AND active = true
      AND effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
      AND LOWER(REPLACE(leave_type, '-', '')) <> 'compoff'
    ORDER BY leave_type, effective_from DESC, updated_at DESC
  `, [code]);

  const comp = await q(`
    SELECT
      COALESCE(SUM(credit), 0) AS credit,
      COALESCE(SUM(used), 0) AS used,
      COALESCE(SUM(balance), 0) AS balance
    FROM (
      SELECT credit, used, balance
      FROM compoff_ledger
      WHERE employee_code = $1
        AND status = 'Active'
        AND (expires_on IS NULL OR expires_on >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date)

      UNION ALL

      SELECT credit, used, balance
      FROM compoff_opening_ledger
      WHERE employee_code = $1
        AND status = 'Active'
        AND effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        AND expires_on >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
    ) AS all_compoff
  `, [code]);

  const elLedger = await q(`
    SELECT COALESCE(SUM(credit), 0) AS credit
    FROM earned_leave_ledger
    WHERE employee_code = $1
      AND credit_date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  `, [code]);

  const approvedUsed = await q(`
    SELECT leave_type,
      COALESCE(SUM(
        LEAST(to_date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
        - GREATEST(from_date, DATE '1900-01-01') + 1
      ), 0) AS used
    FROM leave_requests
    WHERE employee_code = $1
      AND status ILIKE 'approved'
      AND to_date >= date_trunc('month', (NOW() AT TIME ZONE 'Asia/Kolkata'))::date
    GROUP BY leave_type
  `, [code]);

  const openingByType = Object.fromEntries(
    balances.rows.map(x => [x.leave_type, num(x.opening_balance)])
  );

  const usedByType = Object.fromEntries(
    approvedUsed.rows.map(x => [x.leave_type, num(x.used)])
  );

  const elOpening = num(openingByType['Earned Leave']);

  const elAvailable = Math.max(
    0,
    elOpening +
    num(elLedger.rows[0]?.credit) -
    num(usedByType['Earned Leave'])
  );

  const compCredit = num(comp.rows[0]?.credit);
  const compUsed = num(comp.rows[0]?.used);
  const compAvailable = Math.max(0, num(comp.rows[0]?.balance));

  const leaveBalances = {
    'Earned Leave': {
      allocation: elOpening + num(elLedger.rows[0]?.credit),
      used: num(usedByType['Earned Leave']),
      pending: 0,
      available: elAvailable
    },
    'Comp-Off': {
      allocation: compCredit,
      used: compUsed,
      pending: 0,
      available: compAvailable
    }
  };

  const types = ['Earned Leave'];
  return {
    role: 'EMPLOYEE', employeeCode: code, employeeName: emp.name || code,
    notifications: notificationResult.rows,
    location: emp.location || '', designation: emp.designation || '',
    weekOffDay: emp.weekOffDay || 'Not Set', attendanceFrozen: Boolean(emp.attendanceFrozen),
    todayDate: todayIndia,
    attendance: attendanceRows, attendanceMonths, dashboardMonth: month,
    todayPunchState,
    leaves: leaveResult.rows.filter(x => x.code === code),
    corrections: correctionResult.rows.filter(x => x.code === code),
    compoff: [], summary: {
      present: paid.present, absent: paid.daily.filter(x => x.status === 'Absent').length,
      halfDay: paid.half, leaveApproved: leaveResult.rows.filter(x => x.code === code && String(x.status).toLowerCase() === 'approved').length
    },
    leaveBalances, leaveTypes: types, salaryCycle: { start: paid.start, end: paid.end }
  };
}

async function salaryStructure(employeeCode) {
  const r = await q(`
    SELECT * FROM salary_structure
    WHERE employee_code=$1 AND active=true
    ORDER BY COALESCE(effective_from,joining_date,created_at::date) DESC, id DESC
    LIMIT 1`, [employeeCode]);
  return r.rows[0] || null;
}
function structureForUi(s) {
  return {
    basic: num(s?.basic_salary), hra: num(s?.hra),
    special: num(s?.special_allowance), travel: num(s?.travelling_allowance),
    esic: num(s?.esic), ppf: num(s?.ppf), tds: num(s?.tds),
    bankName: s?.bank_name || '', accountNumber: s?.account_number || '',
    ifsc: s?.ifsc || '', pan: s?.pan || '', uan: s?.uan || '',
    aadhaar: s?.aadhaar || '', joiningDate: s?.joining_date ? dateOnly(s.joining_date) : '',
    effectiveFrom: s?.effective_from ? dateOnly(s.effective_from) : ''
  };
}
async function generatePayroll(month, codes, entries, replaceExisting, username) {
  const { start, end } = monthRange(month);
  const client = await pool.connect();
  let generated = 0, replaced = 0;
  try {
    await client.query('BEGIN');
    for (const code of codes) {
      const emp = await client.query('SELECT employee_code,employee_name FROM employees WHERE employee_code=$1 AND active=true', [code]);
      if (!emp.rowCount) continue;
      const st = await client.query(`
        SELECT * FROM salary_structure WHERE employee_code=$1 AND active=true
        ORDER BY COALESCE(effective_from,joining_date,created_at::date) DESC,id DESC LIMIT 1`, [code]);
      if (!st.rowCount) continue;
      const old = await client.query('SELECT id FROM payroll_master WHERE salary_month=$1 AND employee_code=$2', [month, code]);
      if (old.rowCount && !replaceExisting) continue;
      const s = st.rows[0], entry = entries?.[code] || {};
      const attendance = await calculatePaidDays(code, month);
      const days = Math.max(1, attendance.totalDays);
      const paidDays = entry.manualPaidDays ? num(entry.paidDays, attendance.paidDays) : attendance.paidDays;
      const ratio = Math.max(0, Math.min(1, paidDays / days));
      const basic = num(s.basic_salary) * ratio;
      const hra = num(s.hra) * ratio;
      const special = num(s.special_allowance) * ratio;
      const travel = entry.travel !== undefined && entry.travel !== '' ? num(entry.travel) : num(s.travelling_allowance) * ratio;
      const incentive = num(entry.incentive), arrear = num(entry.arrear);
      const esic = (entry.esic !== undefined && entry.esic !== '' ? num(entry.esic) : num(s.esic)) * ratio;
      const ppf = (entry.ppf !== undefined && entry.ppf !== '' ? num(entry.ppf) : num(s.ppf)) * ratio;
      const tds = (entry.tds !== undefined && entry.tds !== '' ? num(entry.tds) : num(s.tds)) * ratio;
      const loan = num(entry.loan), other = num(entry.other);
      const gross = basic + hra + special + travel + incentive + arrear;
      const deductions = esic + ppf + tds + loan + other;
      const net = gross - deductions;
      const values = [
        month, code, basic, hra, special, travel, incentive, arrear, esic, ppf, tds,
        loan, other, gross, deductions, net,
        JSON.stringify({
          employeeName: emp.rows[0].employee_name, paidDays, totalDays: days,
          attendanceCycleStart: start, attendanceCycleEnd: end,
          salaryStructure: structureForUi(s), generatedAt: new Date().toISOString()
        }),
        username
      ];
      if (old.rowCount) {
        await client.query(`
          UPDATE payroll_master SET
            basic_salary=$3,hra=$4,special_allowance=$5,travelling_allowance=$6,
            incentive=$7,arrear=$8,esic=$9,ppf=$10,tds=$11,loan_advance=$12,
            other_deduction=$13,gross_earnings=$14,total_deductions=$15,
            net_payable=$16,snapshot=$17::jsonb,generated_by=$18,generated_at=NOW(),status='Draft'
          WHERE salary_month=$1 AND employee_code=$2`, values);
        replaced++;
      } else {
        await client.query(`
          INSERT INTO payroll_master(
            salary_month,employee_code,basic_salary,hra,special_allowance,
            travelling_allowance,incentive,arrear,esic,ppf,tds,loan_advance,
            other_deduction,gross_earnings,total_deductions,net_payable,
            snapshot,generated_by
          ) VALUES(${values.map((_, i) => `$${i + 1}${i === 16 ? '::jsonb' : ''}`).join(',')})`, values);
        generated++;
      }
    }
    await client.query('COMMIT');
    return { generated, replaced };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

app.get('/api/health', async (_req, res) => {
  try {
    await q('SELECT 1');
    res.json({ success: true, message: 'Local API and PostgreSQL connected' });
  } catch (e) { fail(res, 500, e.message); }
});

app.post('/api', async (req, res) => {
  const { action, payload = {} } = req.body || {};
  const p = payload || {};
  try {
    if (!action) return fail(res, 400, 'Action is required');

    if (action === 'employeeLookup') {
      const code = clean(p.code);
      const r = await q(`
        SELECT employee_code AS code,employee_name AS name,location,designation
        FROM employees WHERE employee_code=$1 AND active=true`, [code]);
      return res.json(ok(r.rowCount ? { found: true, ...r.rows[0] } : { found: false }));
    }

    if (action === 'login') {
      const r = await q(`
        SELECT username,password_hash,role,employee_code
        FROM app_users WHERE LOWER(TRIM(username)) = LOWER(TRIM($1)) AND active=true`, [clean(p.username)]);
      if (!r.rowCount || !(await bcrypt.compare(String(p.password || ''), r.rows[0].password_hash))) {
        return fail(res, 401, 'Invalid username or password');
      }
      const u = r.rows[0];
      await q('UPDATE app_users SET last_login_at=NOW() WHERE id=(SELECT id FROM app_users WHERE LOWER(TRIM(username))=LOWER(TRIM($1)) LIMIT 1)', [u.username]);
      const name = u.role === 'ADMIN' ? 'Administrator' : await employeeName(u.employee_code);
      await audit(u.username, 'LOGIN', { employeeCode: u.employee_code });
      return res.json(ok({
        token: tokenFor(u), role: u.role, username: u.username,
        employeeCode: u.employee_code, employeeName: name
      }));
    }

    if (action === 'requestOTP' || action === 'resetPassword') {
      return fail(res, 501, 'OTP password reset is not configured. Please contact the HRMS administrator.');
    }

    const user = authFromRequest(req);
    if (action === 'logout') return res.json(ok(true));
    if (action === 'refresh' || action === 'dashboard') return res.json(ok(await getDashboard(user)));

    if (action === 'managerAttendanceReport') {
      if (!isManager(user)) return fail(res,403,'Manager access required');
      const month = clean(p.month);
      if (!/^\d{4}-\d{2}$/.test(month)) return fail(res,400,'Select a valid salary cycle month.');
      const employeeCode = clean(p.employeeCode || 'ALL');
      const cycle = monthRange(month);
      const team = await q(`SELECT e.employee_code AS code,e.employee_name AS name,e.location,e.designation
        FROM employee_reporting r JOIN employees e ON e.employee_code=r.employee_code
        WHERE r.manager_employee_code=$1 AND e.active=true
          AND ($2='ALL' OR e.employee_code=$2) ORDER BY e.employee_name`,[user.employeeCode,employeeCode]);
      if (employeeCode!=='ALL' && !team.rowCount) return fail(res,403,'Selected employee is not in your reporting team.');
      const rows=[]; const dailyDetails=[];
      for (const emp of team.rows) {
        const calc=await calculatePaidDays(emp.code,month);
        rows.push({code:emp.code,name:emp.name,location:emp.location||'-',designation:emp.designation||'-',
          present:calc.present,leaveApproved:calc.approvedLeave,weekOff:calc.weekOff,
          compOffGenerated:0,absent:calc.daily.filter(x=>x.status==='Absent').length,
          halfDay:calc.half,paidDays:calc.paidDays});
        if(employeeCode!=='ALL') dailyDetails.push(...calc.daily.map(d=>({...d,code:emp.code,name:emp.name})));
      }
      const managerMonths = await q(`SELECT DISTINCT to_char(CASE WHEN EXTRACT(DAY FROM d.attendance_date)>=26 THEN (date_trunc('month',d.attendance_date)+interval '1 month')::date ELSE date_trunc('month',d.attendance_date)::date END,'YYYY-MM') AS month FROM attendance_dump_days d JOIN employee_reporting r ON r.employee_code=d.employee_code WHERE r.manager_employee_code=$1 AND ($2='ALL' OR d.employee_code=$2) ORDER BY month DESC`,[user.employeeCode,employeeCode]);
      return res.json(ok({selectedMonth:month,selectedEmployee:employeeCode,months:managerMonths.rows.map(x=>x.month),cycleStart:cycle.start,cycleEnd:cycle.end,
        employeeOptions:team.rows,rows,dailyDetails,totals:rows.reduce((a,x)=>({paidDays:a.paidDays+x.paidDays}),{paidDays:0})}));
    }

    if (action === 'managerManagement') {
      requireAdmin(user);
      const managers = await q(`
        SELECT u.employee_code AS code,e.employee_name AS name,e.location
        FROM app_users u JOIN employees e ON e.employee_code=u.employee_code
        WHERE u.role='MANAGER' AND u.active=true AND e.active=true
        ORDER BY e.employee_name`);
      const employees = await q(`
        SELECT e.employee_code AS code,e.employee_name AS name,e.location,e.designation,
          u.role, r.manager_employee_code AS "managerCode",
          me.employee_name AS "managerName"
        FROM employees e
        LEFT JOIN app_users u ON u.employee_code=e.employee_code
        LEFT JOIN employee_reporting r ON r.employee_code=e.employee_code
        LEFT JOIN employees me ON me.employee_code=r.manager_employee_code
        WHERE e.active=true ORDER BY e.employee_name`);
      return res.json(ok({managers:managers.rows,employees:employees.rows}));
    }

    if (action === 'managerSetRole') {
      requireAdmin(user);
      const code=clean(p.employeeCode), makeManager=Boolean(p.makeManager);
      if(!code) return fail(res,400,'Employee Code is required');
      const emp=await q(`SELECT employee_code FROM employees WHERE employee_code=$1 AND active=true`,[code]);
      if(!emp.rowCount) return fail(res,404,'Active employee not found');
      const userRow=await q(`UPDATE app_users SET role=$2 WHERE employee_code=$1 RETURNING username`,[code,makeManager?'MANAGER':'EMPLOYEE']);
      if(!userRow.rowCount) return fail(res,404,'Login account not found for this employee');
      if(!makeManager) {
        await q(`DELETE FROM employee_reporting WHERE manager_employee_code=$1`,[code]);
      }
      await audit(user.username,'MANAGER_ROLE_CHANGED',{employeeCode:code,role:makeManager?'MANAGER':'EMPLOYEE'});
      return res.json(ok({employeeCode:code,role:makeManager?'MANAGER':'EMPLOYEE'}));
    }

    if (action === 'managerAssign') {
      requireAdmin(user);
      const employeeCode=clean(p.employeeCode), managerCode=clean(p.managerEmployeeCode);
      if(!employeeCode) return fail(res,400,'Employee Code is required');
      if(!managerCode) {
        await q(`DELETE FROM employee_reporting WHERE employee_code=$1`,[employeeCode]);
        await audit(user.username,'MANAGER_UNASSIGNED',{employeeCode});
        return res.json(ok({employeeCode,managerEmployeeCode:null}));
      }
      if(employeeCode===managerCode) return fail(res,400,'An employee cannot report to themselves');
      const manager=await q(`SELECT 1 FROM app_users u JOIN employees e ON e.employee_code=u.employee_code WHERE u.employee_code=$1 AND u.role='MANAGER' AND u.active=true AND e.active=true`,[managerCode]);
      if(!manager.rowCount) return fail(res,400,'Selected reporting manager is not active or does not have Manager role');
      const employee=await q(`SELECT 1 FROM employees WHERE employee_code=$1 AND active=true`,[employeeCode]);
      if(!employee.rowCount) return fail(res,404,'Active employee not found');
      await q(`
        INSERT INTO employee_reporting(employee_code,manager_employee_code,assigned_by)
        VALUES($1,$2,$3)
        ON CONFLICT(employee_code) DO UPDATE SET
          manager_employee_code=EXCLUDED.manager_employee_code,
          assigned_by=EXCLUDED.assigned_by,assigned_at=NOW()
      `,[employeeCode,managerCode,user.username]);
      await audit(user.username,'MANAGER_ASSIGNED',{employeeCode,managerEmployeeCode:managerCode});
      return res.json(ok({employeeCode,managerEmployeeCode:managerCode}));
    }

    if (action === 'addEmployee') {
      requireAdmin(user);
      const code = clean(p.code), name = clean(p.name);
      if (!code || !name) return fail(res, 400, 'Employee code and name are required');
      const password = String(p.password || 'ChangeMe@123');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`
          INSERT INTO employees(employee_code,employee_name,location,designation,department,email,mobile,joining_date)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [code, name, p.location || null, p.designation || null, p.department || null,
           p.email || null, p.mobile || null, p.joiningDate || null]);
        await client.query(`
          INSERT INTO app_users(username,password_hash,role,employee_code)
          VALUES($1,$2,'EMPLOYEE',$1)`,
          [code, await bcrypt.hash(password, 12)]);
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
      await audit(user.username, 'ADD_EMPLOYEE', { code, name });
      return res.json(ok({ created: true, code }));
    }

    if (action === 'updateEmployeeMaster') {
      requireAdmin(user);
      const code = clean(p.employeeCode), field = clean(p.field);
      if (!code) return fail(res, 400, 'Employee Code is required');

      let resultValue = p.value;
      if (field.toLowerCase() === 'active') {
        const active = ['YES', 'TRUE', 'ACTIVE'].includes(clean(p.value).toUpperCase());
        const r = await q('UPDATE employees SET active=$2,updated_at=NOW() WHERE employee_code=$1 RETURNING employee_code', [code, active]);
        if (!r.rowCount) return fail(res, 404, 'Employee not found');
        await q('UPDATE app_users SET active=$2 WHERE employee_code=$1', [code, active]);
        resultValue = active ? 'YES' : 'NO';
      } else if (['name', 'employee name'].includes(field.toLowerCase())) {
        const name = clean(p.value);
        if (!name) return fail(res, 400, 'Employee Name cannot be blank');
        const r = await q('UPDATE employees SET employee_name=$2,updated_at=NOW() WHERE employee_code=$1 RETURNING employee_code', [code, name]);
        if (!r.rowCount) return fail(res, 404, 'Employee not found');
        resultValue = name;
      } else if (['location', 'center location'].includes(field.toLowerCase())) {
        const location = clean(p.value);
        const r = await q('UPDATE employees SET location=$2,updated_at=NOW() WHERE employee_code=$1 RETURNING employee_code', [code, location || null]);
        if (!r.rowCount) return fail(res, 404, 'Employee not found');
        resultValue = location;
      } else if (field.toLowerCase() === 'designation') {
        const designation = clean(p.value);
        const r = await q('UPDATE employees SET designation=$2,updated_at=NOW() WHERE employee_code=$1 RETURNING employee_code', [code, designation || null]);
        if (!r.rowCount) return fail(res, 404, 'Employee not found');
        resultValue = designation;
      } else if (field.toLowerCase() === 'department') {
        const department = clean(p.value);
        const r = await q('UPDATE employees SET department=$2,updated_at=NOW() WHERE employee_code=$1 RETURNING employee_code', [code, department || null]);
        if (!r.rowCount) return fail(res, 404, 'Employee not found');
        resultValue = department;
      } else {
        return fail(res, 400, 'Unsupported employee field');
      }
      await audit(user.username, 'UPDATE_EMPLOYEE_MASTER', { employeeCode: code, field, value: resultValue });
      return res.json(ok({ value: resultValue }));
    }

    if (action === 'leave') {
      if (isAdmin(user)) return fail(res, 400, 'Employee login required to apply for leave');
      const code = user.employeeCode;
      await ensureEmployee(code);
      if (await isAttendanceFrozen(code)) return fail(res,423,'Your attendance is frozen by Admin. Leave and attendance correction requests are currently disabled.');
      const from = clean(p.from || p.fromDate), to = clean(p.to || p.toDate), type = clean(p.type || p.leaveType);
      const normalizedType = type.toLowerCase().replace(/[\s-]/g, '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !validDateParts(...from.split('-').map(Number)) || !validDateParts(...to.split('-').map(Number)) || to < from)
        return fail(res, 400, 'Valid From and To dates are required (YYYY-MM-DD).');
      if (!['earnedleave','compoff'].includes(normalizedType)) return fail(res, 400, 'Only Earned Leave and Comp-Off are allowed.');
      const leaveDays = daysInclusive(from, to);
      if (normalizedType === 'compoff') {
        const available = await q(`SELECT COALESCE(SUM(balance),0) AS balance FROM (
          SELECT balance FROM compoff_ledger WHERE employee_code=$1 AND status='Active' AND (expires_on IS NULL OR expires_on >= $2::date)
          UNION ALL
          SELECT balance FROM compoff_opening_ledger WHERE employee_code=$1 AND status='Active'
            AND effective_from <= $2::date AND expires_on >= $2::date
        ) x`, [code, indiaToday()]);
        if (num(available.rows[0]?.balance) < leaveDays) return fail(res, 400, `Insufficient Comp-Off balance. Available: ${num(available.rows[0]?.balance)} day(s); requested: ${leaveDays}.`);
      }
      const r = await q(`
        INSERT INTO leave_requests(employee_code,from_date,to_date,leave_type,reason)
        VALUES($1,$2,$3,$4,$5) RETURNING request_id`, [code, from, to, type, p.reason || null]);
      await notifyApproverForEmployee(code, 'LEAVE_REQUEST', `${await employeeName(code)} (${code}) submitted a ${type} leave request.`);
      await audit(user.username, 'LEAVE_APPLIED', { requestId: r.rows[0].request_id });
      return res.json(ok(true));
    }

    
    if (action === 'uploadAttendanceDump') {
      requireAdmin(user);
      if (!Array.isArray(p.rows) || !p.rows.length) return fail(res,400,'Choose an Excel or CSV attendance file with data rows.');
      if (p.rows.length > 20000) return fail(res,400,'Maximum 20,000 attendance rows per upload. Split the file and upload again.');
      const prepared = [], errors = [];
      for (let i=0;i<p.rows.length;i++) {
        const r=p.rows[i]||{};
        const code=clean(r.employeeCode), date=parseAttendanceDate(r.date);
        const inTime=parseAttendanceTime(r.inTime), outTime=parseAttendanceTime(r.outTime);
        if (!code || !date) { errors.push(`Row ${i+2}: Employee Code and valid Date are required.`); if(errors.length>=10)break; continue; }
        if ((clean(r.inTime) && !inTime) || (clean(r.outTime) && !outTime)) { errors.push(`Row ${i+2}: invalid In Time or Out Time.`); if(errors.length>=10)break; continue; }
        prepared.push({date,code,inTime,outTime});
      }
      if(errors.length) return fail(res,400,'Attendance upload validation failed:\n'+errors.join('\n'));
      const unique=new Map(); for(const row of prepared) unique.set(`${row.code}|${row.date}`,row);
      const rows=[...unique.values()];
      const codes=[...new Set(rows.map(x=>x.code))];
      // Update only employees that already exist and are active in Employee Master.
      // Unknown/inactive codes are skipped; never create employee master records here.
      const found=await q(`SELECT employee_code FROM employees WHERE active=true AND employee_code=ANY($1::text[])`,[codes]);
      const foundSet=new Set(found.rows.map(x=>String(x.employee_code).trim().toUpperCase()));
      const validRows=rows.filter(x=>foundSet.has(String(x.code).trim().toUpperCase()));
      const skippedCodes=codes.filter(x=>!foundSet.has(String(x).trim().toUpperCase()));
      const client=await pool.connect(); let punchCount=0;
      try {
        await client.query('BEGIN');
        for(const row of validRows){
          await client.query(`INSERT INTO attendance_dump_days(employee_code,attendance_date,shift,source_name)
            VALUES($1,$2::date,'','MANUAL_FILE_UPLOAD')
            ON CONFLICT(employee_code,attendance_date) DO UPDATE SET source_name=EXCLUDED.source_name,updated_at=NOW()`,[row.code,row.date]);
          await client.query(`DELETE FROM attendance_punches WHERE employee_code=$1 AND source_row_date=$2::date AND validation_status='BULK_UPLOAD'`,[row.code,row.date]);
          if(row.inTime){
            const stamp=new Date(`${row.date}T${row.inTime}+05:30`);
            if(Number.isNaN(stamp.getTime())) throw new Error(`Invalid In Time for ${row.code} on ${row.date}`);
            await client.query(`INSERT INTO attendance_punches(employee_code,punch_type,punched_at,latitude,longitude,validation_status,source_row_date)
              VALUES($1,'IN',$2,NULL,NULL,'BULK_UPLOAD',$3::date)`,[row.code,stamp.toISOString(),row.date]); punchCount++;
          }
          if(row.outTime){
            const outDate=row.inTime && row.outTime <= row.inTime ? dateOnly(new Date(new Date(row.date+'T00:00:00Z').setUTCDate(new Date(row.date+'T00:00:00Z').getUTCDate()+1))) : row.date;
            const stamp=new Date(`${outDate}T${row.outTime}+05:30`);
            if(Number.isNaN(stamp.getTime())) throw new Error(`Invalid Out Time for ${row.code} on ${row.date}`);
            await client.query(`INSERT INTO attendance_punches(employee_code,punch_type,punched_at,latitude,longitude,validation_status,source_row_date)
              VALUES($1,'OUT',$2,NULL,NULL,'BULK_UPLOAD',$3::date)`,[row.code,stamp.toISOString(),row.date]); punchCount++;
          }
        }
        await client.query('COMMIT');
      } catch(e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
      await audit(user.username,'ATTENDANCE_FILE_UPLOADED',{rows:validRows.length,skippedRows:rows.length-validRows.length,skippedCodes,punches:punchCount,columns:['Date','Employee Code','In Time','Out Time']});
      return res.json(ok({rows:validRows.length,punches:punchCount,skippedRows:rows.length-validRows.length,skippedCodes:skippedCodes.slice(0,100),duplicatesRemoved:prepared.length-rows.length}));
    }

    if (action === 'attendanceFreezeList') {
      requireAdmin(user);
      const r=await q(`SELECT e.employee_code AS code,e.employee_name AS name,e.location,
        COALESCE(w.week_off_day,'Not Set') AS "weekOffDay",COALESCE(f.is_frozen,false) AS frozen
        FROM employees e LEFT JOIN attendance_freezes f ON f.employee_code=e.employee_code
        LEFT JOIN LATERAL (SELECT week_off_day FROM weekoff_master wm WHERE wm.employee_code=e.employee_code AND wm.active=true AND wm.effective_from <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date ORDER BY wm.effective_from DESC,wm.id DESC LIMIT 1) w ON true
        WHERE e.active=true ORDER BY e.employee_name`);
      return res.json(ok({employees:r.rows}));
    }

    if (action === 'saveAttendanceFreeze') {
      requireAdmin(user);
      const frozen=Boolean(p.frozen), all=Boolean(p.all), codes=Array.isArray(p.employeeCodes)?[...new Set(p.employeeCodes.map(clean).filter(Boolean))]:[];
      if(!all&&!codes.length) return fail(res,400,'Select at least one employee or choose all employees.');
      const target=all ? (await q('SELECT employee_code FROM employees WHERE active=true')).rows.map(x=>x.employee_code) : codes;
      if(!target.length) return fail(res,400,'No active employees found.');
      const client=await pool.connect();
      try{
        await client.query('BEGIN');
        for(const code of target){
          await client.query(`INSERT INTO attendance_freezes(employee_code,is_frozen,frozen_by,frozen_at,updated_at)
            SELECT employee_code,$2,$3,CASE WHEN $2 THEN NOW() ELSE NULL END,NOW() FROM employees WHERE employee_code=$1 AND active=true
            ON CONFLICT(employee_code) DO UPDATE SET is_frozen=EXCLUDED.is_frozen,frozen_by=EXCLUDED.frozen_by,
              frozen_at=EXCLUDED.frozen_at,updated_at=NOW()`,[code,frozen,user.username]);
        }
        await client.query('COMMIT');
      }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
      await audit(user.username,frozen?'ATTENDANCE_FROZEN':'ATTENDANCE_UNFROZEN',{all,count:target.length,employeeCodes:all?[]:target});
      return res.json(ok({updated:target.length,frozen}));
    }

    if (action === 'weekOffList') {
      requireAdmin(user);
      const [employees, schedules] = await Promise.all([
        q(`SELECT employee_code AS code, employee_name AS name, location
           FROM employees WHERE active=true ORDER BY employee_name`),
        q(`SELECT w.id,w.employee_code AS "employeeCode",e.employee_name AS "employeeName",
                  w.week_off_day AS "weekOffDay",to_char(w.effective_from,'YYYY-MM-DD') AS "effectiveFrom",
                  w.active
           FROM weekoff_master w JOIN employees e USING(employee_code)
           ORDER BY e.employee_name,w.effective_from DESC,w.id DESC`)
      ]);
      return res.json(ok({ employees: employees.rows, schedules: schedules.rows }));
    }

    if (action === 'saveWeekOff') {
      requireAdmin(user);
      const employeeCode=clean(p.employeeCode), weekOffDay=clean(p.weekOffDay), effectiveFrom=clean(p.effectiveFrom);
      const validDays=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
      if(!employeeCode || !validDays.some(d=>d.toLowerCase()===weekOffDay.toLowerCase()) || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom))
        return fail(res,400,'Select an employee, valid week-off day and effective date.');
      await ensureEmployee(employeeCode);
      const normalizedDay=validDays.find(d=>d.toLowerCase()===weekOffDay.toLowerCase());
      const saved=await q(`INSERT INTO weekoff_master(employee_code,week_off_day,effective_from,active,created_by,updated_at)
        VALUES($1,$2,$3::date,true,$4,NOW())
        ON CONFLICT(employee_code,effective_from) DO UPDATE SET week_off_day=EXCLUDED.week_off_day,active=true,created_by=EXCLUDED.created_by,updated_at=NOW()
        RETURNING id`,[employeeCode,normalizedDay,effectiveFrom,user.username]);
      await audit(user.username,'WEEK_OFF_CONFIGURED',{employeeCode,weekOffDay:normalizedDay,effectiveFrom});
      return res.json(ok({saved:true,id:saved.rows[0].id}));
    }

    if (action === 'adminLeaveBalances') {
      requireAdmin(user);
      const r = await q(`
        SELECT lb.id,lb.employee_code AS "employeeCode",e.employee_name AS "employeeName",
          lb.leave_type AS "leaveType",lb.opening_balance AS "openingBalance",
          to_char(lb.effective_from,'YYYY-MM-DD') AS "effectiveFrom",lb.active
        FROM leave_balance_master lb JOIN employees e USING(employee_code)
        WHERE e.active=true AND LOWER(REPLACE(lb.leave_type,'-','')) <> 'compoff'
        UNION ALL
        SELECT ol.id,ol.employee_code AS "employeeCode",e.employee_name AS "employeeName",
          'Comp-Off' AS "leaveType",ol.credit AS "openingBalance",
          to_char(ol.effective_from,'YYYY-MM-DD') AS "effectiveFrom",(ol.status='Active') AS active
        FROM compoff_opening_ledger ol JOIN employees e USING(employee_code)
        WHERE e.active=true
        ORDER BY "employeeName","leaveType","effectiveFrom" DESC
      `);
      const employees = await q(`SELECT employee_code AS code,employee_name AS name FROM employees WHERE active=true ORDER BY employee_name`);
      return res.json(ok({ rows:r.rows, employees:employees.rows }));
    }
    
    if (action === 'updateLeaveBalance' || action === 'bulkUpdateLeaveBalances') {
      requireAdmin(user);

      const rows = action === 'updateLeaveBalance'
        ? [p]
        : (Array.isArray(p.rows) ? p.rows : []);

      if (!rows.length) return fail(res, 400, 'No leave balance rows received.');
      if (rows.length > 1000) return fail(res, 400, 'Maximum 1000 leave balance rows per upload.');

      const client = await pool.connect();
      let updated = 0;

      try {
        await client.query('BEGIN');

        for (const row of rows) {
          const code = clean(row.employeeCode || row.code);
          const type = clean(row.leaveType || row.type || 'Earned Leave');
          const balance = Number(row.openingBalance ?? row.balance);
          const effective = clean(row.effectiveFrom) || indiaToday();

          if (
            !code || !type || !Number.isFinite(balance) || balance < 0 ||
            !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(effective)
          ) {
            throw new Error('Each row needs a valid Employee ID, Leave Type, non-negative Opening Balance and Effective From date.');
          }

          const employee = await client.query(
            `SELECT employee_code, employee_name
            FROM employees
            WHERE employee_code = $1 AND active = true`,
            [code]
          );

          if (!employee.rowCount) {
            throw new Error('Active employee not found: ' + code);
          }

          const isCompOff = type.toLowerCase().replace(/[\s-]/g, '') === 'compoff';

          if (isCompOff) {
            const existing = await client.query(
              `SELECT id, used, expires_on
              FROM compoff_opening_ledger
              WHERE employee_code = $1
                AND effective_from = $2::date
              FOR UPDATE`,
              [code, effective]
            );

            const used = existing.rowCount
              ? Number(existing.rows[0].used || 0)
              : 0;

            if (used > balance) {
              throw new Error(
                `Comp-Off opening balance for ${code} cannot be less than already used balance (${used}).`
              );
            }

            await client.query(
              `INSERT INTO compoff_opening_ledger
                (employee_code, effective_from, expires_on, credit, used, balance, status)
              VALUES
                (
                  $1,
                  $2::date,
                  $2::date + 60,
                  $3,
                  0,
                  CASE
                    WHEN ($2::date + 60) < $4::date THEN 0
                    ELSE $3
                  END,
                  CASE
                    WHEN ($2::date + 60) < $4::date THEN 'Expired'
                    ELSE 'Active'
                  END
                )
              ON CONFLICT(employee_code, effective_from)
              DO UPDATE SET
                credit = EXCLUDED.credit,
                balance = CASE
                  WHEN EXCLUDED.expires_on < $4::date THEN 0
                  ELSE EXCLUDED.credit - compoff_opening_ledger.used
                END,
                expires_on = EXCLUDED.expires_on,
                status = CASE
                  WHEN EXCLUDED.expires_on < $4::date THEN 'Expired'
                  ELSE 'Active'
                END`,
              [code, effective, balance, indiaToday()]
            );

            if (existing.rowCount) {
              await client.query(
                `UPDATE compoff_opening_ledger
                SET balance = 0, status = 'Expired'
                WHERE employee_code = $1
                  AND effective_from = $2::date
                  AND expires_on < $3::date`,
                [code, effective, indiaToday()]
              );
            }
          } else {
            await client.query(
              `INSERT INTO leave_balance_master
                (employee_code, employee_name, leave_type,
                opening_balance, effective_from, active, updated_at)
              VALUES ($1, $2, $3, $4, $5::date, true, NOW())
              ON CONFLICT(employee_code, leave_type, effective_from)
              DO UPDATE SET
                employee_name = EXCLUDED.employee_name,
                opening_balance = EXCLUDED.opening_balance,
                active = true,
                updated_at = NOW()`,
              [code, employee.rows[0].employee_name, type, balance, effective]
            );
          }

          updated++;

          await client.query(
            `INSERT INTO notifications
              (employee_code, notification_type, message)
            VALUES ($1, 'LEAVE_BALANCE_UPDATED', $2)`,
            [code, `Your ${type} opening leave balance has been updated to ${balance} day(s).`]
          );
        }

        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }

      await audit(user.username, 'LEAVE_BALANCE_UPDATED', { count: updated });
      return res.json(ok({ updated }));
    }


    if (action === 'adminAttendanceUpdate') {
      requireAdmin(user);
      const code = clean(p.employeeCode), date = clean(p.date);
      const inTime = clean(p.inTime), outTime = clean(p.outTime);
      if (!code || parseAttendanceDate(date) !== date || (!inTime && !outTime))
        return fail(res, 400, 'Employee, valid date and at least one punch time are required.');
      await ensureEmployee(code);
      const toIso = time => {
        if (!time) return null;
        if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)) throw new Error('Enter time in HH:MM format.');
        return new Date(`${date}T${time.length===5?time+':00':time}+05:30`).toISOString();
      };
      const inStamp = toIso(inTime), outStamp = toIso(outTime);
      if (inStamp && outStamp && new Date(outStamp) <= new Date(inStamp))
        return fail(res, 400, 'Out Time must be later than In Time.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM attendance_punches WHERE employee_code=$1 AND geofence_location_id IS NULL
          AND validation_status='ADMIN_CORRECTION' AND (punched_at AT TIME ZONE 'Asia/Kolkata')::date=$2::date`, [code,date]);
        if (inStamp) await client.query(`INSERT INTO attendance_punches(employee_code,punch_type,punched_at,latitude,longitude,validation_status)
          VALUES($1,'IN',$2,NULL,NULL,'ADMIN_CORRECTION')`, [code,inStamp]);
        if (outStamp) await client.query(`INSERT INTO attendance_punches(employee_code,punch_type,punched_at,latitude,longitude,validation_status)
          VALUES($1,'OUT',$2,NULL,NULL,'ADMIN_CORRECTION')`, [code,outStamp]);
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
      await notify(code,'ATTENDANCE_UPDATED',`Your attendance for ${date} was updated by Admin. In: ${inTime || '-'}, Out: ${outTime || '-'}.`);
      await audit(user.username,'ADMIN_ATTENDANCE_UPDATED',{employeeCode:code,date,inTime,outTime,remarks:p.remarks||''});
      return res.json(ok({updated:true}));
    }

    if (action === 'correction') {
        if (isAdmin(user)) {
        return fail(res, 400, 'Employee login required to request attendance correction');
        }

        const code = user.employeeCode;
        await ensureEmployee(code);
        if (await isAttendanceFrozen(code)) return fail(res,423,'Your attendance is frozen by Admin. Leave and attendance correction requests are currently disabled.');

        if (!p.date) {
            return fail(res, 400, 'Attendance date is required');
        }

        const makeTimestamp = (date, time) => {
            if (!time) return null;

            const timeValue = String(time).trim();

            // Combine date and time using India timezone
            const timestamp = new Date(`${date}T${timeValue}+05:30`);

            if (Number.isNaN(timestamp.getTime())) {
            throw new Error(`Invalid attendance time: ${timeValue}`);
            }

            return timestamp.toISOString();
        };

        const requestedIn = makeTimestamp(p.date, p.inTime);
        const requestedOut = makeTimestamp(p.date, p.outTime);

        const cycleKey = salaryCycleKeyForDate(p.date);
        if (!cycleKey) return fail(res, 400, 'Invalid attendance date');
        const { start: cycleStart, end: cycleEnd } = salaryCycleBounds(cycleKey);
        const client = await pool.connect();
        let r;
        try {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [code, cycleKey]);
          const used = await client.query(`
            SELECT COUNT(*)::int AS count
            FROM attendance_corrections
            WHERE employee_code=$1 AND lower(status)='approved'
              AND attendance_date >= $2::date AND attendance_date <= $3::date
          `, [code, cycleStart, cycleEnd]);
          if (Number(used.rows[0]?.count || 0) >= 4) {
            await client.query('ROLLBACK');
            return fail(res, 400, 'Your monthly limit of 4 approved attendance corrections has been used.');
          }
          r = await client.query(`
            INSERT INTO attendance_corrections(
            employee_code,
            attendance_date,
            requested_in_time,
            requested_out_time,
            reason
            )
            VALUES($1,$2,$3,$4,$5)
            RETURNING request_id
          `, [
            code,
            p.date,
            requestedIn,
            requestedOut,
            p.reason || null
          ]);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally { client.release(); }

        await notifyApproverForEmployee(
            code,
            'ATTENDANCE_CORRECTION',
            `${await employeeName(code)} (${code}) submitted an attendance correction request.`
        );

        await audit(user.username, 'CORRECTION_APPLIED', {
            requestId: r.rows[0].request_id
        });

        return res.json(ok(true));
    }


    if (action === 'review') {
      if (!isAdmin(user) && !isManager(user)) return fail(res,403,'Admin or Manager access required');
      const type = clean(p.type).toUpperCase();
      const table = type === 'LEAVE' ? 'leave_requests' : type === 'CORRECTION' ? 'attendance_corrections' : type === 'COMPOFF' ? 'compoff_requests' : null;
      if (!table) return fail(res, 400, 'Request type must be LEAVE, CORRECTION or COMPOFF');
      if (isManager(user)) {
        const requestKey = type === 'COMPOFF' ? 'id' : 'request_id';
        const ownership = await q(`
          SELECT 1 FROM ${table} x
          JOIN employee_reporting r ON r.employee_code=x.employee_code
          WHERE x.${requestKey}=$1 AND r.manager_employee_code=$2
        `,[p.id,user.employeeCode]);
        if (!ownership.rowCount) return fail(res,403,'You can review requests only for your assigned employees');
      }
      const status = clean(p.status || p.decision || 'APPROVED');
      const allowed = ['APPROVED', 'REJECTED'];
      if (!allowed.includes(status.toUpperCase())) return fail(res, 400, 'Invalid review status');
      const client = await pool.connect();
      let employeeCode;
      try {
        await client.query('BEGIN');
        if (status.toUpperCase() === 'REJECTED' && !clean(p.remarks)) {
          await client.query('ROLLBACK');
          return fail(res, 400, 'Rejection remarks are mandatory.');
        }
        if (type === 'CORRECTION' && status.toUpperCase() === 'APPROVED') {
          const current = await client.query(`SELECT employee_code,attendance_date,status FROM attendance_corrections WHERE request_id=$1 FOR UPDATE`, [p.id]);
          if (!current.rowCount) { await client.query('ROLLBACK'); return fail(res,404,'Request not found'); }
          if (String(current.rows[0].status || '').toLowerCase() !== 'approved') {
            const cycleKey = salaryCycleKeyForDate(current.rows[0].attendance_date);
            const { start: cycleStart, end: cycleEnd } = salaryCycleBounds(cycleKey);
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [current.rows[0].employee_code, cycleKey]);
            const used = await client.query(`
              SELECT COUNT(*)::int AS count FROM attendance_corrections
              WHERE employee_code=$1 AND lower(status)='approved'
                AND attendance_date >= $2::date AND attendance_date <= $3::date
                AND request_id <> $4
            `, [current.rows[0].employee_code, cycleStart, cycleEnd, p.id]);
            if (Number(used.rows[0]?.count || 0) >= 4) {
              await client.query('ROLLBACK');
              return fail(res,400,'This employee has already used all 4 approved attendance corrections for this salary month.');
            }
          }
        }
        const returning = type === 'CORRECTION'
          ? 'employee_code,attendance_date,requested_in_time,requested_out_time'
          : type === 'COMPOFF'
            ? 'employee_code,worked_date,credit'
            : 'employee_code,from_date,to_date,leave_type';
        const requestKey = type === 'COMPOFF' ? 'id' : 'request_id';
        const r = await client.query(`
          UPDATE ${table} SET status=$2,reviewed_by=$3,reviewed_at=NOW(),review_remarks=$4
          WHERE ${requestKey}=$1 AND LOWER(status) = 'pending' RETURNING ${returning}`,
          [p.id, status[0].toUpperCase() + status.slice(1).toLowerCase(), user.username, p.remarks || null]);
        if (!r.rowCount) { await client.query('ROLLBACK'); return fail(res, 404, 'Request not found'); }
        employeeCode = r.rows[0].employee_code;
        if (type === 'CORRECTION' && status.toUpperCase() === 'APPROVED') {
          const c = r.rows[0];
          // Re-applying an approved correction replaces only its date's earlier correction-origin punches.
          await client.query(`DELETE FROM attendance_punches WHERE employee_code=$1 AND geofence_location_id IS NULL
            AND (punched_at AT TIME ZONE 'Asia/Kolkata')::date=$2::date`, [employeeCode,c.attendance_date]);
          if (c.requested_in_time) await client.query(`INSERT INTO attendance_punches(employee_code,punch_type,punched_at,latitude,longitude,validation_status)
            VALUES($1,'IN',$2,NULL,NULL,'ADMIN_CORRECTION')`,[employeeCode,c.requested_in_time]);
          if (c.requested_out_time) await client.query(`INSERT INTO attendance_punches(employee_code,punch_type,punched_at,latitude,longitude,validation_status)
            VALUES($1,'OUT',$2,NULL,NULL,'ADMIN_CORRECTION')`,[employeeCode,c.requested_out_time]);
        }
        if (type === 'LEAVE' && status.toUpperCase() === 'APPROVED' && String(r.rows[0].leave_type || '').toLowerCase().replace(/[\s-]/g, '') === 'compoff') {
          const c = r.rows[0];
          const needed = daysInclusive(dateOnly(c.from_date), dateOnly(c.to_date));
          const today = indiaToday();
          // Lock all eligible lots, then consume oldest expiry first across both ledgers.
          const weekly = await client.query(`SELECT id,expires_on,balance FROM compoff_ledger
            WHERE employee_code=$1 AND status='Active' AND balance>0
              AND (expires_on IS NULL OR expires_on >= $2::date) FOR UPDATE`, [employeeCode,today]);
          const opening = await client.query(`SELECT id,expires_on,balance FROM compoff_opening_ledger
            WHERE employee_code=$1 AND status='Active' AND balance>0
              AND effective_from <= $2::date AND expires_on >= $2::date FOR UPDATE`, [employeeCode,today]);
          const lots = [
            ...weekly.rows.map(x => ({...x, source:'weekly'})),
            ...opening.rows.map(x => ({...x, source:'opening'}))
          ].sort((a,b) => dateOnly(a.expires_on).localeCompare(dateOnly(b.expires_on)) || a.source.localeCompare(b.source) || Number(a.id)-Number(b.id));
          const available = lots.reduce((sum,x) => sum + num(x.balance), 0);
          if (available + 1e-8 < needed) throw new Error(`Insufficient Comp-Off balance at approval. Available: ${available}; requested: ${needed}.`);
          let remaining = needed;
          for (const lot of lots) {
            if (remaining <= 1e-8) break;
            const take = Math.min(remaining, num(lot.balance));
            if (lot.source === 'weekly') {
              await client.query(`UPDATE compoff_ledger SET used=used+$2,balance=GREATEST(0,balance-$2),status=CASE WHEN balance-$2<=0 THEN 'Used' ELSE status END WHERE id=$1`, [lot.id,take]);
            } else {
              await client.query(`UPDATE compoff_opening_ledger SET used=used+$2,balance=GREATEST(0,balance-$2),status=CASE WHEN balance-$2<=0 THEN 'Used' ELSE status END WHERE id=$1`, [lot.id,take]);
            }
            remaining -= take;
          }
        }
        if (type === 'COMPOFF' && status.toUpperCase() === 'APPROVED') {
          const c=r.rows[0];
          await client.query(`
            INSERT INTO compoff_ledger
              (employee_code,week_start,week_end,credit,used,balance,status,expires_on)
            VALUES($1,$2::date,$2::date,$3,0,$3,'Active',$2::date + 60)
            ON CONFLICT(employee_code,week_start,week_end) DO NOTHING
          `,[employeeCode,c.worked_date,c.credit]);
        }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
      await notify(employeeCode, `${type}_${status.toUpperCase()}`, `${type === 'LEAVE' ? 'Leave' : type === 'COMPOFF' ? 'Comp-Off' : 'Attendance correction'} request ${status.toLowerCase()}. Remarks: ${p.remarks || 'None'}`);
      await audit(user.username, 'REQUEST_REVIEWED', { type, id: p.id, status, remarks: p.remarks || '' });
      return res.json(ok(true));
    }

    if (action === 'revokeRequest') {
      if (isAdmin(user)) return fail(res, 403, 'Employee access required');
      const type = clean(p.type).toUpperCase();
      const table = type === 'LEAVE' ? 'leave_requests' : type === 'CORRECTION' ? 'attendance_corrections' : null;
      if (!table) return fail(res, 400, 'Invalid request type');
      const r = await q(`DELETE FROM ${table} WHERE request_id=$1 AND employee_code=$2 AND lower(status)='pending'`,
        [p.id, user.employeeCode]);
      return res.json(ok({ revoked: r.rowCount > 0 }));
    }

    if (action === 'geofenceSave') {
      requireAdmin(user);
      const name = clean(p.name || p.locationName || 'Main Office');
      const lat = num(p.latitude, NaN), lon = num(p.longitude, NaN), radius = Math.round(num(p.radiusM || p.radiusMeters, 100));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180 || radius < 1) {
        return fail(res, 400, 'Valid latitude, longitude and radius are required');
      }
      const r = await q(`
        INSERT INTO geofence_locations(location_name,latitude,longitude,radius_meters)
        VALUES($1,$2,$3,$4) RETURNING *`, [name, lat, lon, radius]);
      return res.json(ok(r.rows[0]));
    }

    if (action === 'geofenceUpdate') {
      requireAdmin(user);
      const id = num(p.id, 0);
      const name = clean(p.name);
      const lat = num(p.latitude, NaN), lon = num(p.longitude, NaN);
      const radius = Math.round(num(p.radiusM, 100));
      if (!id || !name || !Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180 || radius < 1) {
        return fail(res, 400, 'Valid office ID, name, latitude, longitude and radius are required');
      }
      const r = await q(`UPDATE geofence_locations
        SET location_name=$2,latitude=$3,longitude=$4,radius_meters=$5
        WHERE id=$1 RETURNING id,location_name AS name,latitude,longitude,radius_meters AS "radiusM",active`,
        [id, name, lat, lon, radius]);
      if (!r.rowCount) return fail(res, 404, 'Office geofence not found');
      await audit(user.username, 'GEOFENCE_UPDATED', { id, name });
      return res.json(ok(r.rows[0]));
    }

    if (action === 'geofenceDelete') {
      requireAdmin(user);
      const id = num(p.id, 0);
      if (!id) return fail(res, 400, 'Office geofence ID is required');
      const used = await q('SELECT COUNT(*)::int AS count FROM attendance_punches WHERE geofence_location_id=$1', [id]);
      if (used.rows[0].count > 0) {
        return fail(res, 409, 'This office has attendance history. It cannot be deleted; edit it or keep it inactive instead.');
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM employee_geofence_permissions WHERE geofence_location_id=$1', [id]);
        const r = await client.query('DELETE FROM geofence_locations WHERE id=$1 RETURNING id', [id]);
        if (!r.rowCount) { await client.query('ROLLBACK'); return fail(res, 404, 'Office geofence not found'); }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
      await audit(user.username, 'GEOFENCE_DELETED', { id });
      return res.json(ok(true));
    }

    if (action === 'geofencePermission') {
      requireAdmin(user);
      const code = clean(p.employeeCode), locationId = num(p.geofenceLocationId || p.locationId, 0);
      if (!code) return fail(res, 400, 'Employee code is required');
      await ensureEmployee(code);
      if (p.approved === false && !locationId) {
        const revoked = await q(`
          UPDATE employee_geofence_permissions
          SET approved=false,approved_by=$2,approved_at=NULL
          WHERE employee_code=$1 AND approved=true`, [code, user.username]);
        await audit(user.username, 'GEOFENCE_PERMISSION_REVOKED_ALL', { employeeCode: code, count: revoked.rowCount });
        return res.json(ok({ updated: revoked.rowCount, revokedAll: true }));
      }
      if (!locationId) return fail(res, 400, 'Select an office location to grant access');
      const office = await q('SELECT id FROM geofence_locations WHERE id=$1 AND active=true', [locationId]);
      if (!office.rowCount) return fail(res, 404, 'Active office geofence not found');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const existing = await client.query(`
          SELECT id FROM employee_geofence_permissions
          WHERE employee_code=$1 AND geofence_location_id=$2
          ORDER BY id DESC LIMIT 1 FOR UPDATE`, [code, locationId]);
        if (existing.rowCount) {
          await client.query(`
            UPDATE employee_geofence_permissions
            SET approved=$2,approved_by=$3,approved_at=CASE WHEN $2 THEN NOW() ELSE NULL END
            WHERE id=$1`, [existing.rows[0].id, !!p.approved, user.username]);
        } else {
          await client.query(`
            INSERT INTO employee_geofence_permissions(employee_code,geofence_location_id,approved,approved_by,approved_at)
            VALUES($1,$2,$3,$4,CASE WHEN $3 THEN NOW() ELSE NULL END)`,
            [code, locationId, !!p.approved, user.username]);
        }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
      return res.json(ok(true));
    }

    if (action === 'geofencePunch') {
      if (isAdmin(user)) return fail(res, 403, 'Employee login required');
      const code = user.employeeCode;
      const lat = num(p.latitude, NaN), lon = num(p.longitude, NaN), accuracy = num(p.accuracy || p.accuracyMeters, 0);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
          lat < -90 || lat > 90 || lon < -180 || lon > 180 || accuracy > 500) {
        return fail(res, 400, 'Location unavailable or GPS accuracy is too low. Move to an open area and retry.');
      }
      const locations = await q(`
        SELECT g.* FROM geofence_locations g
        JOIN employee_geofence_permissions ep ON ep.geofence_location_id=g.id
        WHERE ep.employee_code=$1 AND ep.approved=true AND g.active=true
        ORDER BY g.id`, [code]);
      if (!locations.rowCount) return fail(res, 403, 'Admin has not approved your geofence attendance.');
      let chosen = null, distance = Infinity;
      for (const loc of locations.rows) {
        const d = haversine(lat, lon, num(loc.latitude), num(loc.longitude));
        if (d < distance) { chosen = loc; distance = d; }
      }
      if (!chosen || distance > chosen.radius_meters) {
        return fail(res, 403, `You are outside the office radius (${Math.round(distance)}m away).`);
      }
      const type = clean(p.punchType).toUpperCase() === 'OUT' ? 'OUT' : 'IN';
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const latest = await client.query(`
          SELECT punch_type FROM attendance_punches
          WHERE employee_code=$1
            AND (punched_at AT TIME ZONE 'Asia/Kolkata')::date=(NOW() AT TIME ZONE 'Asia/Kolkata')::date
          ORDER BY punched_at DESC LIMIT 1 FOR UPDATE`, [code]);
        const previous = latest.rows[0]?.punch_type;
        if ((type === 'IN' && previous === 'IN') || (type === 'OUT' && previous !== 'IN')) {
          await client.query('ROLLBACK');
          return fail(res, 409, 'Invalid or duplicate punch sequence.');
        }
        const inserted = await client.query(`
          INSERT INTO attendance_punches(
            employee_code,geofence_location_id,punch_type,latitude,longitude,
            accuracy_meters,distance_meters,validation_status
          ) VALUES($1,$2,$3,$4,$5,$6,$7,'ACCEPTED') RETURNING punched_at`,
          [code, chosen.id, type, lat, lon, accuracy, distance]);
        await client.query('COMMIT');
        return res.json(ok({
          punched: true, punchType: type, distanceM: Math.round(distance),
          time: new Date(inserted.rows[0].punched_at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' })
        }));
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
    }

    if (action === 'notifications') {
      const r = await q(`
        SELECT id,notification_type AS type,employee_code AS code,message,status,
          to_char(created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') AS date
        FROM notifications
        WHERE ($1::boolean AND employee_code IS NULL) OR (NOT $1::boolean AND employee_code=$2)
        ORDER BY created_at DESC LIMIT 100`, [isAdmin(user), user.employeeCode || null]);
      return res.json(ok(r.rows));
    }
    if (action === 'readNotification') {
      const id = num(p.id, 0);
      const r = await q(`
        UPDATE notifications SET status='Read'
        WHERE id=$1 AND (($2::boolean AND employee_code IS NULL) OR (NOT $2::boolean AND employee_code=$3))`,
        [id, isAdmin(user), user.employeeCode || null]);
      return res.json(ok({ updated: r.rowCount > 0 }));
    }
    if (action === 'readAllNotifications') {
      const r = await q(`UPDATE notifications SET status='Read'
        WHERE lower(COALESCE(status,''))<>'read'
          AND (($1::boolean AND employee_code IS NULL) OR (NOT $1::boolean AND employee_code=$2))`,
        [isAdmin(user), user.employeeCode || null]);
      return res.json(ok({ updated: r.rowCount }));
    }

    if (action === 'salaryAdminList') {
      requireAdmin(user);
      const r = await q(`
        SELECT e.employee_code AS code,e.employee_name AS name,e.location,e.designation,
          EXISTS(SELECT 1 FROM salary_structure s WHERE s.employee_code=e.employee_code AND s.active=true) AS configured,
          COALESCE((SELECT sp.can_view FROM salary_slip_permissions sp WHERE sp.employee_code=e.employee_code),true) AS can_view_salary
        FROM employees e WHERE e.active=true ORDER BY e.employee_name`);
      const months = await q(`SELECT DISTINCT salary_month FROM payroll_master ORDER BY salary_month DESC`);
      const currentMonth = indiaToday().slice(0, 7);
      return res.json(ok({ employees: r.rows, months: [...new Set([currentMonth, ...months.rows.map(x => x.salary_month)])] }));
    }

    if (action === 'salaryPermissionUpdate') {
      requireAdmin(user);
      const code = clean(p.employeeCode);
      if (!code) return fail(res,400,'Employee ID is required');
      await ensureEmployee(code);
      const canView = p.canView === true || String(p.canView).toLowerCase() === 'true' || String(p.canView).toUpperCase() === 'YES';
      await q(`INSERT INTO salary_slip_permissions(employee_code,can_view,updated_by,updated_at)
        VALUES($1,$2,$3,NOW()) ON CONFLICT(employee_code) DO UPDATE
        SET can_view=EXCLUDED.can_view,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[code,canView,user.username]);
      await audit(user.username,'SALARY_SLIP_PERMISSION_UPDATED',{employeeCode:code,canView});
      await notify(code,'SALARY_SLIP_ACCESS',canView?'Admin has enabled your Salary Slip access.':'Admin has disabled your Salary Slip access.');
      return res.json(ok({employeeCode:code,canView}));
    }

    if (action === 'salaryList') {
      if (!isAdmin(user)) {
        const access = await q(`SELECT COALESCE((SELECT can_view FROM salary_slip_permissions WHERE employee_code=$1),true) AS can_view`,[user.employeeCode]);
        if (!access.rows[0]?.can_view) return fail(res,403,'Salary Slip access is disabled by Admin. Please contact HR/Admin.');
      }
      const params = isAdmin(user) ? [] : [user.employeeCode];
      const sql = isAdmin(user) ? `
        SELECT p.id,p.salary_month AS month,
          to_char(to_date(p.salary_month||'-01','YYYY-MM-DD'),'Mon YYYY') AS "monthLabel",
          p.employee_code AS code,e.employee_name AS name,p.net_payable AS net,
          p.basic_salary,p.hra,p.special_allowance,p.travelling_allowance,p.incentive,p.arrear,
          p.esic,p.ppf,p.tds,p.loan_advance,p.other_deduction,p.gross_earnings,p.total_deductions,
          p.snapshot,p.status
        FROM payroll_master p LEFT JOIN employees e USING(employee_code)
        ORDER BY p.salary_month DESC,e.employee_name` : `
        SELECT p.id,p.salary_month AS month,
          to_char(to_date(p.salary_month||'-01','YYYY-MM-DD'),'Mon YYYY') AS "monthLabel",
          p.employee_code AS code,e.employee_name AS name,p.net_payable AS net,
          p.basic_salary,p.hra,p.special_allowance,p.travelling_allowance,p.incentive,p.arrear,
          p.esic,p.ppf,p.tds,p.loan_advance,p.other_deduction,p.gross_earnings,p.total_deductions,
          p.snapshot,p.status
        FROM payroll_master p LEFT JOIN employees e USING(employee_code)
        WHERE p.employee_code=$1 ORDER BY p.salary_month DESC`;
      const r = await q(sql, params);
      return res.json(ok(r.rows));
    }

    if (action === 'salaryExisting') {
      requireAdmin(user);
      const codes = Array.isArray(p.employeeCodes) ? p.employeeCodes : [];
      if (!codes.length) return res.json(ok({ exists: false, duplicates: [] }));
      const r = await q(`
        SELECT p.employee_code AS code,e.employee_name AS name
        FROM payroll_master p LEFT JOIN employees e USING(employee_code)
        WHERE p.salary_month=$1 AND p.employee_code=ANY($2::varchar[])`,
        [p.month, codes]);
      return res.json(ok({ exists: r.rowCount > 0, duplicates: r.rows }));
    }

    if (action === 'salaryGetStructure') {
      const code = isAdmin(user) ? clean(p.employeeCode) : user.employeeCode;
      if (!code) return fail(res, 400, 'Employee code is required');
      const s = await salaryStructure(code);
      return res.json(ok({ structure: structureForUi(s) }));
    }

    if (action === 'salarySaveStructure') {
      requireAdmin(user);
      const code = clean(p.employeeCode), x = p.structure || p;
      await ensureEmployee(code);
      const existing = await q(`
        SELECT id FROM salary_structure WHERE employee_code=$1 AND active=true
        ORDER BY COALESCE(effective_from,joining_date,created_at::date) DESC,id DESC LIMIT 1`, [code]);
      const vals = [
        num(x.basic), num(x.hra), num(x.special), num(x.travel), num(x.esic), num(x.ppf), num(x.tds),
        x.bankName || null, x.accountNumber || null, x.ifsc || null, x.pan || null, x.uan || null,
        x.aadhaar || null, x.joiningDate || null, x.effectiveFrom || null
      ];
      if (existing.rowCount) {
        await q(`
          UPDATE salary_structure SET basic_salary=$2,hra=$3,special_allowance=$4,
            travelling_allowance=$5,esic=$6,ppf=$7,tds=$8,bank_name=$9,
            account_number=$10,ifsc=$11,pan=$12,uan=$13,aadhaar=$14,
            joining_date=$15,effective_from=$16,active=true
          WHERE id=$1`, [existing.rows[0].id, ...vals]);
      } else {
        await q(`
          INSERT INTO salary_structure(
            employee_code,basic_salary,hra,special_allowance,travelling_allowance,
            esic,ppf,tds,bank_name,account_number,ifsc,pan,uan,aadhaar,joining_date,effective_from
          ) VALUES($1,${vals.map((_, i) => `$${i + 2}`).join(',')})`, [code, ...vals]);
      }
      await audit(user.username, 'SALARY_STRUCTURE_SAVED', { employeeCode: code });
      return res.json(ok(true));
    }

    if (action === 'salaryGetPaidDays') {
      const code = isAdmin(user) ? clean(p.employeeCode) : user.employeeCode;
      const result = await calculatePaidDays(code, clean(p.month));
      return res.json(ok({ paidDays: Number(result.paidDays.toFixed(1)), daysInMonth: result.totalDays }));
    }

    if (action === 'salaryGenerate') {
      requireAdmin(user);
      const codes = Array.isArray(p.employeeCodes) ? p.employeeCodes.map(clean).filter(Boolean) : [];
      const result = await generatePayroll(clean(p.month), codes, p.entries || {}, !!p.replaceExisting, user.username);
      await audit(user.username, 'SALARY_GENERATED', { month: p.month, ...result });
      return res.json(ok(result));
    }

    if (action === 'salaryPdf') {
      const id = num(p.id, 0);
      if (!id) return fail(res, 400, 'Salary slip ID is required');
      if (!isAdmin(user)) {
        const access = await q(`SELECT COALESCE((SELECT can_view FROM salary_slip_permissions WHERE employee_code=$1),true) AS can_view`,[user.employeeCode]);
        if (!access.rows[0]?.can_view) return fail(res,403,'Salary Slip access is disabled by Admin. Please contact HR/Admin.');
      }
      const result = await q(`
        SELECT p.*,e.employee_name,e.location,e.designation
        FROM payroll_master p
        LEFT JOIN employees e USING(employee_code)
        WHERE p.id=$1 AND ($2::boolean OR p.employee_code=$3)
        LIMIT 1`, [id, isAdmin(user), user.employeeCode || null]);
      if (!result.rowCount) return fail(res, 404, 'Salary slip not found');
      const row = result.rows[0];
      const pdfEscape = s => String(s ?? '-')
        .replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
        .replace(/[^\x20-\x7E]/g, '?');
      const money = v => 'Rs. ' + num(v).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
      const snap = row.snapshot && typeof row.snapshot === 'object' ? row.snapshot : {};
      const monthLabel = new Date(`${row.salary_month}-01T00:00:00Z`).toLocaleDateString('en-IN',{month:'long',year:'numeric',timeZone:'UTC'});
      const cmds=[];
      const textAt=(x,y,text,size=9,bold=false,color='0 0 0')=>{
        cmds.push(`${color} rg BT /${bold?'F2':'F1'} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`);
      };
      const rect=(x,y,w,h,stroke='0.78 0.78 0.78',fill=null)=>{
        if(fill){cmds.push(`${fill} rg ${x} ${y} ${w} ${h} re f`);}
        cmds.push(`${stroke} RG 0.7 w ${x} ${y} ${w} ${h} re S`);
      };
      const line=(x1,y1,x2,y2)=>cmds.push(`0.78 0.78 0.78 RG 0.7 w ${x1} ${y1} m ${x2} ${y2} l S`);
      // Actual Bright Future logo watermark (pre-faded JPEG image).
      cmds.push('q 0.72 0 0 0.72 175 355 cm /Logo Do Q');
      textAt(60,795,'BRIGHT FUTURE EDUKNOWLEDGE LLP',16,true,'0.12 0.12 0.12');
      textAt(60,779,'Reg.: E-28, GANESH VIHAR COLONY, NANDANPURA, Sipri Bazar, Jhansi, Uttar Pradesh -284003',7);
      textAt(60,766,'Co. Office: Moti Niwas, BANK ROAD BHAWANIPUR ZIRAT, Motihari Head Post Office, Belsarai, Purbi Champaran,',7);
      textAt(210,754,'Bihar, 845401',7);
      textAt(225,727,`Salary Slip - ${row.salary_month}`,12,true);
      const empName=row.employee_name||snap.employeeName||row.employee_code;
      const bank=snap.bankName||snap.bank_name||'-',account=snap.accountNumber||snap.account_number||'-';
      const ifsc=snap.ifsc||'-',pan=snap.pan||'-',uan=snap.uan||'-';
      const join=snap.joiningDate||snap.joining_date||'-';
      const details=[
        [`Employee ID: ${row.employee_code}`,`Employee Name: ${empName}`],
        [`Designation: ${row.designation||'-'}`,`Location: ${row.location||'-'}`],
        [`Bank: ${bank}`,`Account No.: ${account}`],
        [`IFSC: ${ifsc}`,`PAN: ${pan}`],
        [`UAN: ${uan}`,`Joining Date: ${join}`],
        [`Days in Month: ${snap.totalDays??'-'}`,`Paid Days: ${snap.paidDays??'-'}`]
      ];
      let y=704;
      for(const pair of details){rect(52,y-13,491,21);line(298,y-13,298,y+8);textAt(58,y-5,pair[0],8,true);textAt(304,y-5,pair[1],8,true);y-=21;}
      const left=60,right=320,top=552,rowH=26;
      rect(left,top-220,246,220);rect(right,top-220,215,220);
      textAt(left+8,top-17,'Earnings',10,true);textAt(right+8,top-17,'Deductions',10,true);
      const earning=[['Basic Salary',row.basic_salary],['HRA',row.hra],['Special Allowance',row.special_allowance],['Travel Allowance',row.travelling_allowance],['Incentive',row.incentive],['Arrear',row.arrear],['Gross Earnings',row.gross_earnings]];
      const deductions=[['ESIC',row.esic],['PPF',row.ppf],['TDS',row.tds],['Loan & Advance',row.loan_advance],['Other Deduction',row.other_deduction],['Total Deductions',row.total_deductions]];
      let ey=top-40;
      for(let i=0;i<earning.length;i++){line(left,ey-8,left+246,ey-8);textAt(left+8,ey,earning[i][0],8,i===6);textAt(left+155,ey,money(earning[i][1]),8,i===6);ey-=rowH;}
      let dy=top-40;
      for(let i=0;i<deductions.length;i++){line(right,dy-8,right+215,dy-8);textAt(right+8,dy,deductions[i][0],8,i===5);textAt(right+133,dy,money(deductions[i][1]),8,i===5);dy-=rowH;}
      rect(52,280,491,48);textAt(370,300,'Net Payable:',13);textAt(455,300,money(row.net_payable),13,true);
      rect(52,245,491,25);textAt(60,254,'This slip is system generated, signature not required.',8,true);
      textAt(90,218,'LLP No. ACE-4375, Contract No. 9019319288, 9716098136, Email: info@brightfutures.edu@gmail.com',7);
      const content=Buffer.from(cmds.join('\n'),'ascii');
      // PDF image XObject. The image is optional so PDF generation still works if the asset is missing.
      let logoBytes=null;
      try { logoBytes=await readFile(new URL('../public/logo-watermark.jpg', import.meta.url)); } catch {}
      const objects=[
        Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
        Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
        Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> /XObject << /Logo 7 0 R >> >> /Contents 6 0 R >>'),
        Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
        Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'),
        Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`),content,Buffer.from('\nendstream')]),
        logoBytes ? Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 120 /Height 120 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${logoBytes.length} >>\nstream\n`),logoBytes,Buffer.from('\nendstream')]) : Buffer.from('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\n\xff\xff\xff\nendstream','binary')
      ];
      const chunks=[Buffer.from('%PDF-1.4\n')], offsets=[0]; let byteOffset=chunks[0].length;
      for(let i=0;i<objects.length;i++){
        offsets.push(byteOffset);
        const head=Buffer.from(`${i+1} 0 obj\n`),tail=Buffer.from('\nendobj\n');
        chunks.push(head,objects[i],tail); byteOffset+=head.length+objects[i].length+tail.length;
      }
      const xrefOffset=byteOffset;
      let xref=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
      for(let i=1;i<offsets.length;i++)xref+=String(offsets[i]).padStart(10,'0')+' 00000 n \n';
      xref+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
      chunks.push(Buffer.from(xref));
      const pdf=Buffer.concat(chunks);
      return res.json(ok({filename:`Salary_Slip_${row.employee_code}_${row.salary_month}.pdf`,base64:pdf.toString('base64')}));
    }

    if (action === 'employeeAttendanceCycle') {
      if (isAdmin(user) || !user.employeeCode) return fail(res,403,'Employee access required');
      const month=clean(p.month);
      if(!/^\d{4}-\d{2}$/.test(month)) return fail(res,400,'Select a valid salary cycle month.');
      const cycle=monthRange(month);
      const paid=await calculatePaidDays(user.employeeCode,month,{tillDate:true});
      const attendance=paid.daily.slice().reverse().map(d=>({date:d.date,dateKey:d.date,inTime:d.inTime,outTime:d.outTime,hours:Number(num(d.hours).toFixed(2)),punchEvents:d.punchEvents||[],status:d.status,paid:d.paid,isApprovedLeave:Boolean(d.isApprovedLeave),compOffGenerated:false}));
      return res.json(ok({month,attendance}));
    }

    if (action === 'employeeAttendanceReport') {
      requireAdmin(user);
      const month = clean(p.month) || indiaToday().slice(0, 7);
      const location = clean(p.location || 'ALL'), selectedEmployee = clean(p.employeeCode || 'ALL');
      const fromDate=clean(p.fromDate), toDate=clean(p.toDate);
      const rangeMode=!!(fromDate || toDate);
      let start,end;
      if(rangeMode){
        if(!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)||!/^\d{4}-\d{2}-\d{2}$/.test(toDate)||fromDate>toDate) return fail(res,400,'Please select a valid From Date and To Date.');
        start=fromDate; end=capAtToday(toDate);
        if (end < start) return fail(res,400,'Selected date range is after today.');
      }else { const cycle=monthRange(month); start=cycle.start; end=capAtToday(cycle.end); }
      const employeeResult = await q(`SELECT e.employee_code AS code,e.employee_name AS name,e.location,e.designation,
          COALESCE(w.week_off_day,'Not Set') AS "weekOffDay"
        FROM employees e
        LEFT JOIN LATERAL (SELECT week_off_day FROM weekoff_master wm WHERE wm.employee_code=e.employee_code AND wm.active=true AND wm.effective_from <= $3::date ORDER BY wm.effective_from DESC,wm.id DESC LIMIT 1) w ON true
        WHERE e.active=true AND ($1='ALL' OR e.location=$1) AND ($2='ALL' OR e.employee_code=$2)
        ORDER BY e.employee_name`, [location, selectedEmployee, end]);
      const rows=[]; let selectedDaily=[];
      const buildEmployeeAttendanceRow = async e => {
        let daily=[]; let compBalance=0;
        if(!rangeMode){
          const a=await calculatePaidDays(e.code,month,{tillDate:true}); daily=a.daily; compBalance=a.compBalance;
        }else{
          const punches=await getPunchDays(e.code,start,end);
          const dump=await q(`SELECT attendance_date FROM attendance_dump_days WHERE employee_code=$1 AND attendance_date BETWEEN $2::date AND $3::date`,[e.code,start,end]);
          const sourceDates=new Set(dump.rows.map(x=>dateOnly(x.attendance_date)));
          const punchMap=new Map(punches.filter(x=>sourceDates.has(dateOnly(x.d))).map(x=>[dateOnly(x.d),{hours:num(x.hours),inTime:x.check_in,outTime:x.check_out,punchEvents:x.punch_events||[]} ]));
          const leaves=await q(`SELECT from_date,to_date,leave_type FROM leave_requests WHERE employee_code=$1 AND status ILIKE 'approved' AND to_date >= $2::date AND from_date <= $3::date`,[e.code,start,end]);
          const weekoffs=await q(`SELECT week_off_day,effective_from FROM weekoff_master WHERE employee_code=$1 AND active=true AND effective_from <= $2::date ORDER BY effective_from`,[e.code,end]);
          const comp=await q(`SELECT COALESCE(SUM(credit),0) AS credit FROM compoff_ledger WHERE employee_code=$1 AND week_end BETWEEN $2::date AND $3::date`,[e.code,start,end]);
          compBalance=num(comp.rows[0]?.credit);
          for(let dt=new Date(start+'T00:00:00Z');dt<=new Date(end+'T00:00:00Z');dt.setUTCDate(dt.getUTCDate()+1)){
            const d=dateOnly(dt),punch=punchMap.get(d),weekday=dt.toLocaleDateString('en-US',{weekday:'long',timeZone:'UTC'});
            const leave=leaves.rows.find(x=>d>=dateOnly(x.from_date)&&d<=dateOnly(x.to_date));
            const applicable=weekoffs.rows.filter(x=>dateOnly(x.effective_from)<=d).at(-1);
            let status=(sourceDates.has(d) && d<=indiaToday())?'Absent':'Not Marked',paid=0;
            if(punch&&punch.hours>=9)status='Present',paid=1;
            else if(punch&&punch.hours>4.3)status='Half Day',paid=.5;
            else if(leave)status=leave.leave_type||'Leave',paid=1;
            else if(applicable&&String(applicable.week_off_day).toLowerCase()===weekday.toLowerCase())status='Week Off',paid=1;
            daily.push({date:d,inTime:punch?.inTime?new Date(punch.inTime).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Kolkata'}):'-',outTime:punch?.outTime?new Date(punch.outTime).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Kolkata'}):'-',hours:Number((punch?.hours||0).toFixed(2)),punchEvents:punch?.punchEvents||[],status,paid});
          }
        }
        const present=daily.filter(x=>x.status==='Present').length,half=daily.filter(x=>x.status==='Half Day').length;
        const approvedLeaveResult=await q(`SELECT COUNT(*)::int AS count FROM leave_requests WHERE employee_code=$1 AND status ILIKE 'approved' AND to_date >= $2::date AND from_date <= $3::date`,[e.code,start,end]);
        const leaveApproved=Number(approvedLeaveResult.rows[0]?.count||0);
        const weekOff=daily.filter(x=>x.status==='Week Off').length,absent=daily.filter(x=>x.status==='Absent').length;
        // A Comp-Off credit is a leave balance, not a paid attendance day.
        // Approved Comp-Off leave is already represented in daily.paid.
        const paidDays=Math.min(daily.length,daily.reduce((sum,x)=>sum+x.paid,0));
        return { row:{code:e.code,name:e.name,location:e.location||'',designation:e.designation||'',weekOffDay:e.weekOffDay||'Not Set',present,leaveApproved,weekOff,compOffGenerated:Number(compBalance.toFixed(1)),absent,halfDay:half,paidDays:Number(paidDays.toFixed(1))}, daily:e.code===selectedEmployee?daily:null };
      };
      // Process a small batch concurrently: avoids the previous one-employee-at-a-time N+1 wait
      // while keeping PostgreSQL connection usage bounded.
      for (let i=0; i<employeeResult.rows.length; i+=6) {
        const batch=employeeResult.rows.slice(i,i+6);
        const results=await Promise.all(batch.map(buildEmployeeAttendanceRow));
        for (const result of results) { rows.push(result.row); if (result.daily) selectedDaily=result.daily; }
      }
      const totalPaid=rows.reduce((sum,x)=>sum+x.paidDays,0);
      const locations=await q(`SELECT DISTINCT location FROM employees WHERE active=true AND location IS NOT NULL ORDER BY location`);
      const months=await q(`SELECT DISTINCT to_char(CASE WHEN EXTRACT(DAY FROM attendance_date)>=26 THEN (date_trunc('month',attendance_date)+interval '1 month')::date ELSE date_trunc('month',attendance_date)::date END,'YYYY-MM') AS month FROM attendance_dump_days ORDER BY month DESC`);
      const allEmployees=await q(`SELECT employee_code AS code,employee_name AS name FROM employees WHERE active=true ORDER BY employee_name`);
      return res.json(ok({rows,totals:{paidDays:Number(totalPaid.toFixed(1))},locations:locations.rows.map(x=>x.location),months:months.rows.map(x=>x.month),employeeOptions:allEmployees.rows,selectedLocation:location,selectedMonth:month,selectedEmployee,cycleStart:start,cycleEnd:end,rangeMode,selectedFromDate:rangeMode?start:'',selectedToDate:rangeMode?end:'',dailyDetails:selectedEmployee!=='ALL'?selectedDaily:[]}));
    }

    if (action === 'changePassword') {
      const oldPassword = String(p.oldPassword || ''), newPassword = String(p.newPassword || '');
      if (newPassword.length < 8) return fail(res, 400, 'New password must be at least 8 characters');
      const r = await q('SELECT id,password_hash FROM app_users WHERE username=$1 AND active=true', [user.username]);
      if (!r.rowCount || !(await bcrypt.compare(oldPassword, r.rows[0].password_hash))) {
        return fail(res, 400, 'Current password is incorrect');
      }
      await q('UPDATE app_users SET password_hash=$2 WHERE id=$1',
        [r.rows[0].id, await bcrypt.hash(newPassword, 12)]);
      await audit(user.username, 'PASSWORD_CHANGED');
      return res.json(ok(true));
    }

    if (action === 'processWeekOffCompOff') {
      requireAdmin(user);
      // Evaluate each worked date against the schedule that was effective on that exact date.
      const workedDays=await q(`
        SELECT ap.employee_code,(ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date AS worked_date,
          MIN(ap.punched_at) FILTER(WHERE ap.punch_type='IN') AS tin,
          MAX(ap.punched_at) FILTER(WHERE ap.punch_type='OUT') AS tout,
          w.week_off_day,w.effective_from
        FROM attendance_punches ap
        JOIN LATERAL (
          SELECT week_off_day,effective_from FROM weekoff_master wm
          WHERE wm.employee_code=ap.employee_code AND wm.active=true
            AND wm.effective_from <= (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date
          ORDER BY wm.effective_from DESC,wm.id DESC LIMIT 1
        ) w ON true
        WHERE (ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        GROUP BY ap.employee_code,(ap.punched_at AT TIME ZONE 'Asia/Kolkata')::date,w.week_off_day,w.effective_from
        HAVING COUNT(*) FILTER(WHERE ap.punch_type='IN')>0 AND COUNT(*) FILTER(WHERE ap.punch_type='OUT')>0
      `);
      let processed=0;
      for(const row of workedDays.rows){
        const dayName=new Date(dateOnly(row.worked_date)+'T00:00:00Z').toLocaleDateString('en-US',{weekday:'long',timeZone:'UTC'});
        if(dayName.toLowerCase()!==String(row.week_off_day).toLowerCase()) continue;
        const result=await q(`INSERT INTO compoff_ledger(employee_code,week_start,week_end,credit,used,balance,status,expires_on)
          VALUES($1,$2::date,$2::date,1,0,1,'Active',$2::date + 60)
          ON CONFLICT(employee_code,week_start,week_end) DO NOTHING RETURNING id`,[row.employee_code,dateOnly(row.worked_date)]);
        if(result.rowCount) processed++;
      }
      await audit(user.username,'COMPOFF_PROCESSED',{processed});
      return res.json(ok({processed}));
    }

    return fail(res, 400, `Unsupported action: ${action}`);
  } catch (e) {
    console.error(`[API ${action || 'unknown'}]`, e);
    const status = e.status || (e.code === '23505' ? 409 : e.code === '23503' ? 400 : 500);
    const message = e.code === '23505'
      ? 'A record with the same unique value already exists.'
      : e.code === '23503'
        ? 'Related employee or location record was not found.'
        : e.message || 'Internal server error';
    return fail(res, status, message);
  }
});

await initDb();

// One employee can report to only one manager; one manager can have many employees.
await q(`
  CREATE TABLE IF NOT EXISTS employee_reporting (
    employee_code TEXT PRIMARY KEY REFERENCES employees(employee_code) ON DELETE CASCADE,
    manager_employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
    assigned_by TEXT,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT employee_reporting_not_self CHECK (employee_code <> manager_employee_code)
  )
`);
await q(`CREATE INDEX IF NOT EXISTS employee_reporting_manager_idx ON employee_reporting(manager_employee_code)`);

await q(`
  CREATE TABLE IF NOT EXISTS compoff_requests (
    id BIGSERIAL PRIMARY KEY,
    employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
    worked_date DATE NOT NULL,
    credit NUMERIC(8,2) NOT NULL DEFAULT 1,
    status VARCHAR(20) NOT NULL DEFAULT 'Pending',
    reviewed_by TEXT,
    reviewed_at TIMESTAMPTZ,
    review_remarks TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(employee_code,worked_date)
  )
`);



// Effective-dated weekly-off configuration and comp-off ledger.
await q(`CREATE TABLE IF NOT EXISTS weekoff_master (
  id BIGSERIAL PRIMARY KEY,
  employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
  week_off_day VARCHAR(12) NOT NULL CHECK (week_off_day IN ('Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday')),
  effective_from DATE NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(employee_code,effective_from)
)`);
// Upgrade existing databases created before the weekly-off audit columns existed.
await q(`ALTER TABLE weekoff_master ADD COLUMN IF NOT EXISTS created_by TEXT`);
await q(`ALTER TABLE weekoff_master ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
await q(`ALTER TABLE weekoff_master ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
// Older databases may have weekoff_master without the unique key required by saveWeekOff's ON CONFLICT.
// Keep the newest row for each employee/effective date, then add a matching non-partial unique index.
await q(`DELETE FROM weekoff_master a USING weekoff_master b
  WHERE a.employee_code=b.employee_code AND a.effective_from=b.effective_from AND a.id < b.id`);
await q(`CREATE UNIQUE INDEX IF NOT EXISTS weekoff_master_employee_effective_uidx
  ON weekoff_master(employee_code,effective_from)`);
await q(`CREATE INDEX IF NOT EXISTS weekoff_master_lookup_idx ON weekoff_master(employee_code,effective_from DESC) WHERE active=true`);
await q(`CREATE TABLE IF NOT EXISTS compoff_ledger (
  id BIGSERIAL PRIMARY KEY,
  employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  week_end DATE NOT NULL,
  credit NUMERIC(8,2) NOT NULL DEFAULT 1,
  used NUMERIC(8,2) NOT NULL DEFAULT 0,
  balance NUMERIC(8,2) NOT NULL DEFAULT 1,
  status VARCHAR(20) NOT NULL DEFAULT 'Active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(employee_code,week_start,week_end)
)`);
await q(`
  CREATE UNIQUE INDEX IF NOT EXISTS compoff_ledger_employee_week_uidx
  ON compoff_ledger(employee_code, week_start, week_end)
`);
await q(`CREATE INDEX IF NOT EXISTS compoff_ledger_employee_status_idx ON compoff_ledger(employee_code,status)`);

// Admin opening Comp-Off ledger with 60-day expiry
await q(`
  CREATE TABLE IF NOT EXISTS compoff_opening_ledger (
    id BIGSERIAL PRIMARY KEY,
    employee_code TEXT NOT NULL
      REFERENCES employees(employee_code) ON DELETE CASCADE,
    effective_from DATE NOT NULL,
    expires_on DATE NOT NULL,
    credit NUMERIC(8,2) NOT NULL DEFAULT 0,
    used NUMERIC(8,2) NOT NULL DEFAULT 0,
    balance NUMERIC(8,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'Active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(employee_code, effective_from)
  )
`);

await q(`
  CREATE INDEX IF NOT EXISTS compoff_opening_employee_status_idx
  ON compoff_opening_ledger(employee_code, status, expires_on)
`);

// Earned Leave credit ledger: monthly credits are recorded in one row.
await q(`
  CREATE TABLE IF NOT EXISTS earned_leave_ledger (
    id BIGSERIAL PRIMARY KEY,
    employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
    credit_date DATE NOT NULL,
    credit NUMERIC(8,2) NOT NULL DEFAULT 1,
    remarks TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(employee_code, credit_date)
  )
`);

await q(`
  CREATE INDEX IF NOT EXISTS earned_leave_ledger_employee_date_idx
  ON earned_leave_ledger(employee_code, credit_date)
`);

// Add 60-day expiry support to existing Comp-Off records.
await q(`
  ALTER TABLE compoff_ledger
  ADD COLUMN IF NOT EXISTS expires_on DATE
`);

// Both historical manual and new automatic Comp-Off use Effective Date + 60 days.
// In this ledger, week_end is the effective/worked date for a one-day Comp-Off entry.
await q(`
  UPDATE compoff_ledger
  SET expires_on = week_end + 60
  WHERE expires_on IS NULL
`);



// Admin-controlled employee visibility for Salary Slips. Default is visible unless Admin turns it off.
await q(`CREATE TABLE IF NOT EXISTS salary_slip_permissions (
  employee_code TEXT PRIMARY KEY REFERENCES employees(employee_code) ON DELETE CASCADE,
  can_view BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`);

// Employee leave opening balances maintained by Admin (EL and Comp-Off supported).
await q(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS company TEXT, ADD COLUMN IF NOT EXISTS category TEXT, ADD COLUMN IF NOT EXISTS grade TEXT, ADD COLUMN IF NOT EXISTS team TEXT, ADD COLUMN IF NOT EXISTS shift TEXT`);
await q(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS department TEXT`);
await q(`CREATE TABLE IF NOT EXISTS attendance_freezes (employee_code TEXT PRIMARY KEY REFERENCES employees(employee_code) ON DELETE CASCADE, is_frozen BOOLEAN NOT NULL DEFAULT FALSE, frozen_by TEXT, frozen_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
await q(`CREATE TABLE IF NOT EXISTS leave_balance_master (
  id BIGSERIAL PRIMARY KEY, employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
  employee_name TEXT, leave_type TEXT NOT NULL, opening_balance NUMERIC(10,2) NOT NULL DEFAULT 0,
  effective_from DATE NOT NULL DEFAULT CURRENT_DATE, active BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(employee_code,leave_type,effective_from)
)`);
await q(`ALTER TABLE leave_balance_master ADD COLUMN IF NOT EXISTS id BIGSERIAL, ADD COLUMN IF NOT EXISTS employee_name TEXT, ADD COLUMN IF NOT EXISTS effective_from DATE NOT NULL DEFAULT CURRENT_DATE, ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE, ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
await q(`DELETE FROM leave_balance_master a USING leave_balance_master b WHERE a.ctid < b.ctid AND a.employee_code=b.employee_code AND a.leave_type=b.leave_type AND a.effective_from=b.effective_from`);
await q(`CREATE UNIQUE INDEX IF NOT EXISTS leave_balance_master_emp_type_effective_uidx ON leave_balance_master(employee_code,leave_type,effective_from)`);

// Preserve every employee/date row from uploaded Excel/CSV files, including blank punches.
// Missing dates are Not Marked; only a present source row with no valid punches is Absent.
await q(`CREATE TABLE IF NOT EXISTS attendance_dump_days (
  id BIGSERIAL PRIMARY KEY,
  employee_code TEXT NOT NULL REFERENCES employees(employee_code) ON DELETE CASCADE,
  attendance_date DATE NOT NULL,
  shift TEXT,
  source_name TEXT NOT NULL DEFAULT 'Attendance Dump',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(employee_code,attendance_date)
)`);

// Admin-approved correction punches are manual records and have no GPS coordinates.
// Real employee geofence punches still validate and store GPS in the API before insertion.
await q(`ALTER TABLE attendance_punches
  ALTER COLUMN latitude DROP NOT NULL,
  ALTER COLUMN longitude DROP NOT NULL`);
await q(`ALTER TABLE attendance_punches ADD COLUMN IF NOT EXISTS source_row_date DATE`);
console.log('Attendance correction GPS-null migration checked.');

if (process.env.SEED_ADMIN === 'true') {
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'Admin@123';
  const existing = await q('SELECT id FROM app_users WHERE lower(username)=lower($1)', [username]);

  if (!existing.rowCount) {
    await q(`
      INSERT INTO app_users(username,password_hash,role,employee_code,active)
      VALUES($1,$2,'ADMIN',NULL,true)`,
      [username, await bcrypt.hash(password, 12)]);
    console.log(`Seed admin created: ${username}`);
  } else {
    console.log(`Seed admin already exists: ${username}`);
  }
}

/* ===== AUTOMATIC EL & COMPOFF SCHEDULER: START ===== */

let automaticProcessingRunning = false;

async function runAutomaticProcessing() {
  if (automaticProcessingRunning) return;

  automaticProcessingRunning = true;

  try {
    console.log('Starting automatic EL and Comp-Off processing...');
    await processAutomaticLeaveAndCompOff();
    console.log('Automatic processing completed.');
  } catch (error) {
    console.error('Automatic processing failed:', error);
  } finally {
    automaticProcessingRunning = false;
  }
}

setTimeout(() => {
  void runAutomaticProcessing();
}, 15000);

setInterval(() => {
  void runAutomaticProcessing();
}, 24 * 60 * 60 * 1000);

/* ===== AUTOMATIC EL & COMPOFF SCHEDULER: END ===== */

const apiServer = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Bright Future HRMS API running at http://127.0.0.1:${PORT}`);
});
apiServer.on('error', error => {
  if (error?.code === 'EADDRINUSE') {
    console.error(`
Port ${PORT} is already in use. Another HRMS backend is already running.
Stop the old process or use the existing server; do not start node server/index.js while npm run dev is already running.
Windows: netstat -ano | findstr :${PORT}  then  taskkill /PID <PID> /F
`);
    process.exit(1);
  }
  console.error('HRMS API server failed to start:', error);
  process.exit(1);
});