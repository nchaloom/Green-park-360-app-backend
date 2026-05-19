// ============================================================
//  GREEN PARK 360 — Backend API Server
//  Version: Ultrasonic + IR Slots (No ESP-CAM)
//
//  Install: npm install express cors body-parser uuid qrcode
//  Run:     node server.js
//
//  SESSION FLOW (no plate recognition):
//  1. Car arrives → ultrasonic → POST /api/entry/request
//  2. Server creates session with ID + entry timestamp
//  3. Session ID returned to ESP32 (logged for reference)
//  4. IR sensors update slot availability in real time
//  5. Driver opens app → sees active session → pays
//  6. App calls POST /api/payment/session → session marked paid
//  7. Car approaches exit → POST /api/exit/request
//  8. Server checks: any paid session at this site? → open gate
// ============================================================

const express    = require('express');
const cors       = require('cors');
const bodyParser = require('body-parser');
const { v4: uuidv4 } = require('uuid');
const QRCode     = require('qrcode');

const app  = express();
const PORT = 3000;

app.use(cors());
app.use(bodyParser.json({ limit: '2mb' }));
app.use(express.static('public'));

// ============================================================
//  AUTH
// ============================================================

const API_KEY = 'gp360-secret-key-2025';

function requireApiKey(req, res, next) {
  if (req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ============================================================
//  DATABASE (in-memory — replace with MongoDB in production)
// ============================================================

const db = {

  sites: {
    'SITE_001': {
      id:            'SITE_001',
      name:          'KCC Parking Site',
      location:      'Kigali City Center',
      latitude:      -1.9441,
      longitude:     30.0619,
      totalSlots:    5,
      freeSlots:     5,
      slots:         Array.from({length: 5}, (_, i) => ({ slot_id: i+1, occupied: false })),
      ratePerHour:   500,   // Rwf per hour
      deviceOnline:  false,
      lastHeartbeat: null,
      entryGate:     'closed',
      exitGate:      'closed',
    },
    'SITE_002': {
      id:            'SITE_002',
      name:          'Nyabugogo Parking',
      location:      'Nyabugogo, Kigali',
      latitude:      -1.9299,
      longitude:     30.0450,
      totalSlots:    3,
      freeSlots:     3,
      slots:         Array.from({length: 3}, (_, i) => ({ slot_id: i+1, occupied: false })),
      ratePerHour:   300,
      deviceOnline:  false,
      lastHeartbeat: null,
      entryGate:     'closed',
      exitGate:      'closed',
    },
  },

  // Sessions: { session_id: { id, site_id, entryTime, paid, exited, fee, ... } }
  sessions: {},

  // Completed transactions
  transactions: [],

  // Registered users
  users: {
    '+250790000000': {
      name:    'John Doe',
      phone:   '+250790000000',
      balance: 15000,
    },
  },

  // Device health
  devices: {},
};

// ============================================================
//  HELPERS
// ============================================================

function calcFee(entryTime, exitTime, ratePerHour) {
  const hours = (exitTime - entryTime) / (1000 * 60 * 60);
  return Math.max(Math.ceil(hours), 1) * ratePerHour;
}

function calcDuration(entryTime, exitTime) {
  const ms = exitTime - entryTime;
  const m  = Math.floor(ms / 60000);
  const h  = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

function notify(phone, msg) {
  // TODO: plug in Africa's Talking SMS or Firebase FCM
  console.log(`📱 NOTIFY → ${phone}: ${msg}`);
}

// Find the oldest unpaid + unexited session at a site
function findActiveSession(site_id) {
  return Object.values(db.sessions)
    .filter(s => s.site_id === site_id && !s.exited)
    .sort((a, b) => a.entryTime - b.entryTime)[0] || null;
}

// Find the oldest PAID + unexited session at a site (ready to exit)
function findPaidSession(site_id) {
  return Object.values(db.sessions)
    .filter(s => s.site_id === site_id && s.paid && !s.exited)
    .sort((a, b) => a.entryTime - b.entryTime)[0] || null;
}

// ============================================================
//  IoT: POST /api/entry/request
//  Called by ESP32 when ultrasonic detects car at entry.
//  Checks free slots. Creates a new session. Returns allowed.
// ============================================================

app.post('/api/entry/request', requireApiKey, (req, res) => {
  const { site_id } = req.body;
  const site = db.sites[site_id];

  if (!site) {
    return res.json({ allowed: false, message: 'Site not found', free_slots: 0 });
  }

  if (site.freeSlots <= 0) {
    console.log(`❌ Entry denied at ${site_id} — parking full`);
    return res.json({ allowed: false, message: 'Parking is full', free_slots: 0 });
  }

  // Create a new session
  const sessionId = uuidv4().substring(0, 8).toUpperCase(); // Short readable ID e.g. "A1B2C3D4"
  db.sessions[sessionId] = {
    id:        sessionId,
    site_id,
    site_name: site.name,
    entryTime: Date.now(),
    paid:      false,
    exited:    false,
    fee:       null,
    exitTime:  null,
    paymentMethod: null,
    paymentRef:    null,
  };

  site.entryGate = 'open';
  console.log(`✅ Entry allowed at ${site_id} — Session: ${sessionId} | Free: ${site.freeSlots}`);

  res.json({
    allowed:    true,
    session_id: sessionId,
    free_slots: site.freeSlots,
    rate:       site.ratePerHour,
    message:    'Entry allowed. Session started.',
  });
});

// ============================================================
//  IoT: POST /api/exit/request
//  Called by ESP32 when ultrasonic detects car at exit gate.
//  Looks for a PAID session at this site.
//  If found → open gate + close session.
//  If not   → deny, driver must pay first.
// ============================================================

app.post('/api/exit/request', requireApiKey, (req, res) => {
  const { site_id } = req.body;
  const site    = db.sites[site_id];
  const session = findPaidSession(site_id);

  if (!session) {
    // No paid session — check if there's an unpaid one
    const unpaid = findActiveSession(site_id);
    if (unpaid) {
      const fee      = calcFee(unpaid.entryTime, Date.now(), site.ratePerHour);
      const duration = calcDuration(unpaid.entryTime, Date.now());
      console.log(`⏳ Exit denied at ${site_id} — Session ${unpaid.id} not paid. Fee: ${fee} Rwf`);
      return res.json({
        paid:       false,
        session_id: unpaid.id,
        amount:     fee,
        duration,
        message:    `Please pay ${fee} Rwf in the app. Session ID: ${unpaid.id}`,
      });
    }
    // No active session at all — open gate (edge case)
    return res.json({ paid: true, amount: 0, message: 'No session — gate opened' });
  }

  // Paid session found → mark as exited
  session.exited   = true;
  session.exitTime = Date.now();

  // Free up a slot
  site.freeSlots  = Math.min(site.totalSlots, site.freeSlots + 1);
  site.exitGate   = 'open';

  console.log(`✅ Exit granted at ${site_id} — Session: ${session.id} | Fee: ${session.fee} Rwf`);

  res.json({
    paid:       true,
    session_id: session.id,
    amount:     session.fee,
    duration:   calcDuration(session.entryTime, session.exitTime),
    message:    'Payment confirmed — gate opening',
  });
});

// ============================================================
//  IoT: POST /api/slots/update
//  Called by ESP32 whenever any IR slot sensor changes state.
// ============================================================

app.post('/api/slots/update', requireApiKey, (req, res) => {
  const { site_id, slots, free_slots, total_slots } = req.body;
  const site = db.sites[site_id];

  if (site) {
    site.slots      = slots;
    site.freeSlots  = free_slots;
    site.totalSlots = total_slots;
    console.log(`🅿️  Slots at ${site_id}: ${free_slots}/${total_slots} free`);
  }

  res.json({ success: true });
});

// ============================================================
//  IoT: POST /api/device/heartbeat
//  Called by ESP32 every 30 seconds.
// ============================================================

app.post('/api/device/heartbeat', requireApiKey, (req, res) => {
  const { site_id, ip, uptime_ms, wifi_rssi, entry_gate, exit_gate, free_slots, total_slots } = req.body;
  const site = db.sites[site_id];

  if (site) {
    site.deviceOnline  = true;
    site.lastHeartbeat = Date.now();
    if (entry_gate) site.entryGate = entry_gate;
    if (exit_gate)  site.exitGate  = exit_gate;
  }

  db.devices[site_id] = { ip, uptime_ms, wifi_rssi, entry_gate, exit_gate, free_slots, total_slots, lastSeen: Date.now() };
  console.log(`💓 Heartbeat: ${site_id} | IP: ${ip} | RSSI: ${wifi_rssi} dBm | Free: ${free_slots}/${total_slots}`);

  res.json({ success: true, serverTime: Date.now() });
});

// ============================================================
//  APP: POST /api/payment/session
//  User opens the app, sees their active session, and pays.
//  Supported methods: wallet | mtn_momo | airtel_money | card
// ============================================================

app.post('/api/payment/session', (req, res) => {
  const { session_id, phone, payment_method } = req.body;

  if (!session_id) {
    return res.status(400).json({ error: 'session_id is required' });
  }

  const session = db.sessions[session_id];
  if (!session) {
    return res.status(404).json({ error: 'Session not found. Check your session ID.' });
  }
  if (session.paid) {
    return res.json({ success: false, message: 'This session has already been paid.' });
  }
  if (session.exited) {
    return res.json({ success: false, message: 'This session has already been closed.' });
  }

  const site     = db.sites[session.site_id];
  const fee      = calcFee(session.entryTime, Date.now(), site.ratePerHour);
  const duration = calcDuration(session.entryTime, Date.now());
  const user     = db.users[phone];
  const ref      = uuidv4().substring(0, 8).toUpperCase();

  let success = false;

  if (payment_method === 'wallet') {
    if (!user) return res.json({ success: false, message: 'Account not found for wallet payment' });
    if (user.balance < fee) {
      return res.json({
        success: false,
        message: `Insufficient balance. Need ${fee} Rwf, you have ${user.balance} Rwf. Please top up.`
      });
    }
    user.balance -= fee;
    success = true;
    console.log(`💳 Wallet: ${fee} Rwf from ${phone}. New balance: ${user.balance} Rwf`);

  } else if (payment_method === 'mtn_momo') {
    // TODO: Integrate MTN MoMo API
    // POST to https://sandbox.momodeveloper.mtn.com/collection/v1_0/requesttopay
    success = true;
    console.log(`📲 MTN MoMo: ${fee} Rwf from ${phone} — (integrate MTN API here)`);

  } else if (payment_method === 'airtel_money') {
    // TODO: Integrate Airtel Money API
    success = true;
    console.log(`📲 Airtel Money: ${fee} Rwf from ${phone} — (integrate Airtel API here)`);

  } else if (payment_method === 'card') {
    // TODO: Integrate DPO Group or Stripe
    success = true;
    console.log(`💳 Card: ${fee} Rwf — (integrate payment gateway here)`);

  } else {
    return res.status(400).json({ error: `Unknown payment method: ${payment_method}` });
  }

  if (success) {
    // Mark session as paid
    session.paid          = true;
    session.fee           = fee;
    session.paymentRef    = ref;
    session.paymentMethod = payment_method;

    // Record transaction
    db.transactions.push({
      id:          uuidv4(),
      session_id:  session_id,
      phone:       phone || 'guest',
      site_id:     session.site_id,
      site_name:   site.name,
      amount:      -fee,
      duration,
      method:      payment_method,
      payment_ref: ref,
      timestamp:   Date.now(),
    });

    if (phone) notify(phone,
      `✅ Payment confirmed! ${fee} Rwf (${duration}) at ${site.name}. Ref: ${ref}. Drive to exit gate — it will open automatically.`
    );

    console.log(`💰 Payment OK — Session: ${session_id} | ${fee} Rwf | ${payment_method} | Ref: ${ref}`);

    return res.json({
      success:    true,
      session_id,
      amount:     fee,
      duration,
      ref,
      message:    `Payment confirmed! Drive to the exit gate — it will open automatically. Ref: ${ref}`,
    });
  }

  res.json({ success: false, message: 'Payment failed. Please try again.' });
});

// ============================================================
//  APP: GET /api/session/:session_id
//  App fetches current session details (fee preview, duration)
// ============================================================

app.get('/api/session/:session_id', (req, res) => {
  const session = db.sessions[req.params.session_id];
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const site     = db.sites[session.site_id];
  const now      = session.exited ? session.exitTime : Date.now();
  const fee      = calcFee(session.entryTime, now, site.ratePerHour);
  const duration = calcDuration(session.entryTime, now);

  res.json({
    session_id:     session.id,
    site_name:      site.name,
    entry_time:     session.entryTime,
    duration,
    fee,
    rate_per_hour:  site.ratePerHour,
    paid:           session.paid,
    exited:         session.exited,
    payment_ref:    session.paymentRef || null,
    payment_method: session.paymentMethod || null,
  });
});

// ============================================================
//  APP: GET /api/qr/:site_id
//  Returns a QR code the driver scans in the app to pay.
//  QR encodes a deep link that opens the payment screen.
// ============================================================

app.get('/api/qr/:site_id', async (req, res) => {
  const site_id = req.params.site_id;
  const session = findActiveSession(site_id);

  if (!session) {
    return res.json({ error: 'No active session at this site' });
  }

  const site     = db.sites[site_id];
  const fee      = calcFee(session.entryTime, Date.now(), site.ratePerHour);
  const duration = calcDuration(session.entryTime, Date.now());

  // Deep link that opens the Green Park 360 app to the payment screen
  const url = `greenpark360://pay?site=${site_id}&session=${session.id}&amount=${fee}`;

  try {
    const qrDataUrl = await QRCode.toDataURL(url, {
      width:  300,
      margin: 2,
      color:  { dark: '#0f4d0f', light: '#ffffff' },
    });

    res.json({
      qr:         qrDataUrl,   // base64 PNG — render in app or on kiosk screen
      session_id: session.id,
      site_id,
      amount:     fee,
      duration,
      url,
    });
  } catch (err) {
    res.status(500).json({ error: 'QR generation failed' });
  }
});

// ============================================================
//  APP: GET /api/sites — all sites with live data
// ============================================================

app.get('/api/sites', (req, res) => {
  const sites = Object.values(db.sites).map(s => ({
    id:            s.id,
    name:          s.name,
    location:      s.location,
    latitude:      s.latitude,
    longitude:     s.longitude,
    freeSlots:     s.freeSlots,
    totalSlots:    s.totalSlots,
    slots:         s.slots,
    ratePerHour:   s.ratePerHour,
    deviceOnline:  s.deviceOnline,
    lastHeartbeat: s.lastHeartbeat,
    entryGate:     s.entryGate,
    exitGate:      s.exitGate,
  }));
  res.json({ sites });
});

// ============================================================
//  APP: GET /api/live/:site_id — real-time slot data
//  Polled by the app every 5 seconds
// ============================================================

app.get('/api/live/:site_id', (req, res) => {
  const site = db.sites[req.params.site_id];
  if (!site) return res.status(404).json({ error: 'Site not found' });

  res.json({
    site_id:       site.id,
    name:          site.name,
    freeSlots:     site.freeSlots,
    totalSlots:    site.totalSlots,
    slots:         site.slots,
    deviceOnline:  site.deviceOnline,
    ratePerHour:   site.ratePerHour,
    timestamp:     Date.now(),
  });
});

// ============================================================
//  APP: GET /api/transactions/:phone
// ============================================================

app.get('/api/transactions/:phone', (req, res) => {
  const txs = db.transactions
    .filter(t => t.phone === req.params.phone)
    .sort((a, b) => b.timestamp - a.timestamp);
  res.json({ transactions: txs });
});

// ============================================================
//  APP: POST /api/login
// ============================================================

app.post('/api/login', (req, res) => {
  const { phone } = req.body;
  const user = db.users[phone];
  if (user) {
    res.json({ success: true, user: { name: user.name, phone: user.phone, balance: user.balance } });
  } else {
    res.status(401).json({ success: false, message: 'User not found' });
  }
});

// ============================================================
//  ADMIN: GET /api/dashboard
// ============================================================

app.get('/api/dashboard', (req, res) => {
  const revenue = db.transactions.reduce((s, t) => s + Math.abs(t.amount), 0);
  res.json({
    totalSites:     Object.keys(db.sites).length,
    totalUsers:     Object.keys(db.users).length,
    totalTx:        db.transactions.length,
    totalRevenue:   revenue,
    activeSessions: Object.values(db.sessions).filter(s => !s.exited).length,
    paidSessions:   Object.values(db.sessions).filter(s => s.paid && !s.exited).length,
    sites:          Object.values(db.sites),
    devices:        db.devices,
  });
});

// ============================================================
//  TEST ENDPOINT — simulate a car entering (for testing)
//  GET /api/test/entry/:site_id
// ============================================================

app.get('/api/test/entry/:site_id', (req, res) => {
  const site_id  = req.params.site_id;
  const site     = db.sites[site_id];
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const sessionId = uuidv4().substring(0, 8).toUpperCase();
  db.sessions[sessionId] = {
    id: sessionId, site_id, site_name: site.name,
    entryTime: Date.now(), paid: false, exited: false,
    fee: null, exitTime: null, paymentMethod: null, paymentRef: null,
  };
  console.log(`🧪 TEST entry at ${site_id} — Session: ${sessionId}`);
  res.json({ message: 'Test session created', session_id: sessionId, site_id });
});

// ============================================================
//  START SERVER
// ============================================================

app.listen(PORT, '0.0.0.0', () => {
  console.log('\n╔══════════════════════════════════════════════╗');
  console.log('║   GREEN PARK 360 — Backend API (No Cam)     ║');
  console.log(`║   http://0.0.0.0:${PORT}                       ║`);
  console.log('╚══════════════════════════════════════════════╝\n');
  console.log('[IoT]  POST /api/entry/request');
  console.log('[IoT]  POST /api/exit/request');
  console.log('[IoT]  POST /api/slots/update');
  console.log('[IoT]  POST /api/device/heartbeat');
  console.log('[APP]  GET  /api/sites');
  console.log('[APP]  GET  /api/live/:site_id');
  console.log('[APP]  GET  /api/qr/:site_id');
  console.log('[APP]  GET  /api/session/:session_id');
  console.log('[APP]  POST /api/payment/session');
  console.log('[APP]  GET  /api/transactions/:phone');
  console.log('[TEST] GET  /api/test/entry/:site_id');
  console.log('');
});
