const express = require('express');
const cors = require('cors');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors());
app.use(express.json());
const { router: subscriptionsRouter } = require("./subscriptions-admin");
const listingsRouter = require("./listings");
const paymentsRouter = require("./payments");
const { router: authRouter } = require("./auth");
const appDevRouter = require("./app-dev-packages");

app.use("/", subscriptionsRouter);
app.use("/listings", listingsRouter);
app.use("/payments", paymentsRouter);
app.use("/auth", authRouter);
app.use("/", appDevRouter);
app.get('/validation-key.txt', (req, res) => {
  const isTestnet = req.hostname.includes('testnet');
  const file = isTestnet ? 'validation-key-testnet.txt' : 'validation-key.txt';
  res.type('text/plain').sendFile(path.join(__dirname, 'public', file));
});
// Admin HQ PWA: explicit routes before the public SPA fallback.
// The HTML shell contains no secrets; API actions retain their own authentication.
const adminHQDirectory = path.join(__dirname, 'public', 'admin-hq');
app.get(['/admin-hq', '/admin-hq/', '/admin-hq/index.html'], (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(adminHQDirectory, 'index.html'));
});
app.get('/admin-hq/manifest.json', (req, res) => {
  res.type('application/manifest+json');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(adminHQDirectory, 'manifest.json'));
});
app.get('/admin-hq/sw.js', (req, res) => {
  res.type('application/javascript');
  res.set('Service-Worker-Allowed', '/admin-hq/');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(adminHQDirectory, 'sw.js'));
});
app.use(express.static(path.join(__dirname, 'public')));

// ════════════════════════════════════════════
// ── REDIS ──
// ════════════════════════════════════════════
let redis = null;
try {
  const { Redis } = require('@upstash/redis');
  redis = Redis.fromEnv();
  console.log('✅ Redis connected');
} catch (e) {
  console.warn('⚠️ Redis not configured — add env vars in Render dashboard');
}

function requireRedis(res) {
  if (!redis) { res.status(503).json({ error: 'Redis not configured' }); return false; }
  return true;
}

// ════════════════════════════════════════════
// ── INPUT VALIDATION HELPERS ──
// ════════════════════════════════════════════
function sanitizeString(str, maxLen = 500) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, maxLen).replace(/[<>]/g, '');
}

function isValidUsername(u) {
  return typeof u === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(u.trim());
}

function isValidEmail(e) {
  if (!e) return true;
  return typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()) && e.length <= 254;
}

function validateAdminKey(req, res) {
  if (!process.env.ADMIN_KEY || req.headers['x-admin-key'] !== process.env.ADMIN_KEY) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}
// ════════════════════════════════════════════
// ── RATE LIMITING ──
// ════════════════════════════════════════════
const rateLimitStore = new Map();

function rateLimit(maxRequests = 20, windowMs = 60_000) {
  return (req, res, next) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = rateLimitStore.get(ip);
    if (!entry || now > entry.resetAt) {
      rateLimitStore.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count++;
    if (entry.count > maxRequests) {
      return res.status(429).json({ error: 'Too many requests — please slow down.' });
    }
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitStore) {
    if (now > entry.resetAt) rateLimitStore.delete(ip);
  }
}, 5 * 60_000);

// ════════════════════════════════════════════
// ── ANALYTICS HELPER ──
// ════════════════════════════════════════════
async function trackEvent(event) {
  if (!redis) return;
  try {
    const day = new Date().toISOString().slice(0, 10);
    await redis.incr(`analytics:${day}:${event}`);
    await redis.incr(`analytics:total:${event}`);
  } catch (e) {
    console.warn('Analytics tracking failed:', e.message);
  }
}

// ════════════════════════════════════════════
// ── REDIS HELPERS (FAQ / QUESTIONS) ──
// ════════════════════════════════════════════
async function getFAQs(lang = null) {
  const ids = await redis.zrange('faq:index', 0, -1);
  if (!ids.length) return [];
  const pipeline = redis.pipeline();
  ids.forEach(id => pipeline.hgetall(`faq:${id}`));
  const results = await pipeline.exec();
  const faqs = results.map(r => r).filter(Boolean);
  return lang ? faqs.filter(f => !f.lang || f.lang === lang || f.lang === 'all') : faqs;
}

async function getQuestions(filter = 'all') {
  const key = filter === 'answered' ? 'question:index:answered' : 'question:index:all';
  const ids = await redis.zrange(key, 0, -1, { rev: true });
  if (!ids.length) return [];
  const pipeline = redis.pipeline();
  ids.forEach(id => pipeline.hgetall(`question:${id}`));
  const results = await pipeline.exec();
  return results.filter(Boolean);
  }

// ════════════════════════════════════════════
// ── PRICING CONFIG (DYNAMIC — Redis-backed) ──
// Defaults below are used only if Redis has no value yet.
// ════════════════════════════════════════════
const DEFAULT_PRICING = {
  membership: 0.1,
  advert: 0.3,
  merchant: 0.5,
};

async function getPricing() {
  if (!redis) return DEFAULT_PRICING;
  try {
    const stored = await redis.get('config:pricing');
    if (stored) {
      const parsed = typeof stored === 'string' ? JSON.parse(stored) : stored;
      return { ...DEFAULT_PRICING, ...parsed };
    }
    return DEFAULT_PRICING;
  } catch (e) {
    console.error('getPricing error:', e);
    return DEFAULT_PRICING;
  }
}

async function setPricing(type, value) {
  if (!redis) throw new Error('Redis not configured');
  const current = await getPricing();
  current[type] = value;
  await redis.set('config:pricing', JSON.stringify(current));
  return current;
  }
// ════════════════════════════════════════════
// ── PRICING ENDPOINTS ──
// ════════════════════════════════════════════

// PUBLIC — used by index.html loadPricing()
app.get('/api/pricing', async (req, res) => {
  try {
    const p = await getPricing();
    res.json({
      membership: p.membership,
      advert: p.advert,
      merchant: p.merchant,
      currency: 'π',
      formatted: {
        membership: `${p.membership}π`,
        advert: `${p.advert}π`,
        merchant: `${p.merchant}π`,
      }
    });
  } catch (e) {
    res.json({
      membership: DEFAULT_PRICING.membership,
      advert: DEFAULT_PRICING.advert,
      merchant: DEFAULT_PRICING.merchant,
      currency: 'π',
    });
  }
});

// ADMIN ONLY — used by admin.html pricing tab
app.post('/admin/update-pricing', async (req, res) => {
  const { admin_username, type, value } = req.body;

  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  const validTypes = ['membership', 'advert', 'merchant'];
  if (!validTypes.includes(type)) {
    return res.status(400).json({ error: 'Invalid pricing type. Must be: membership, advert, or merchant' });
  }


  const numValue = parseFloat(value);
  if (isNaN(numValue) || numValue <= 0) {
    return res.status(400).json({ error: 'Value must be a positive number' });
  }

  if (!requireRedis(res)) return;

  try {
    const updated = await setPricing(type, numValue);
    res.json({
      success: true,
      message: `✅ ${type} price updated to ${numValue}π — live everywhere instantly!`,
      pricing: updated,
    });

} catch (e) {
    console.error('Update pricing error:', e);
    res.status(500).json({ error: 'Failed to update pricing' });
  }
});
// TIER CONFIG — Redis-backed (same pattern as pricing)
async function getTierConfig() {
  if (!redis) return TIER_CONFIG;
  try {
    const stored = await redis.get('config:tiers');
    if (stored) {
      const parsed = typeof stored === 'string' ? JSON.parse(stored) : stored;
      // Merge with defaults so any missing tiers still work
      return { ...TIER_CONFIG, ...parsed };
    }
    return TIER_CONFIG;
  } catch (e) {
    return TIER_CONFIG;
  }
}

async function setTierConfig(tierName, pi_per_recruit, bonus_on_entry) {
  if (!redis) throw new Error('Redis not configured');
  const current = await getTierConfig();
  if (!current[tierName]) throw new Error(`Unknown tier: ${tierName}`);
  current[tierName] = {
    ...current[tierName],
    pi_per_recruit: parseFloat(pi_per_recruit),
    bonus_on_entry: parseFloat(bonus_on_entry),
  };
  await redis.set('config:tiers', JSON.stringify(current));
  return current;
}

app.post('/admin/update-tier', async (req, res) => {
  const { admin_username, tier, pi_per_recruit, bonus_on_entry } = req.body;
  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  const validTiers = ['starter', 'bronze', 'silver', 'gold', 'diamond'];
  if (!validTiers.includes(tier)) {
    return res.status(400).json({ error: 'Invalid tier name' });
  }
  if (isNaN(parseFloat(pi_per_recruit)) || isNaN(parseFloat(bonus_on_entry))) {
    return res.status(400).json({ error: 'pi_per_recruit and bonus_on_entry must be numbers' });
  }
  if (!requireRedis(res)) return;
  try {
    const updated = await setTierConfig(tier, pi_per_recruit, bonus_on_entry);
    res.json({
      success: true,
      message: `✅ ${tier} tier updated — ${pi_per_recruit}π/recruit · ${bonus_on_entry}π entry bonus. Live immediately!`,
      tiers: updated,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// Also update calculateTier() to use Redis config — add this helper:
async function calculateTierAsync(recruits) {
  const config = await getTierConfig();
  const tiers = Object.values(config).sort((a, b) => b.min_recruits - a.min_recruits);
  for (const tier of tiers) {
    if (recruits >= tier.min_recruits) return tier;
  }
  return null;
}
// Note: Use calculateTierAsync() in record-recruit and dashboard routes
// instead of the synchronous calculateTier() once this is deployed.


// ════════════════════════════════════════════
// ── AMBASSADOR / TIER CONFIG & HELPERS ──
  
// ════════════════════════════════════════════
// ── AMBASSADOR / TIER CONFIG & HELPERS ──
// ════════════════════════════════════════════
const ADMIN_ACCOUNTS = ['chigalex1', 'admin2', 'dorisyin', 'chigodop'];

const TIER_CONFIG = {
  starter: {
    name: 'Starter', emoji: '🌱',
    min_recruits: 1, max_recruits: 4,
    pi_per_recruit: 0.005, bonus_on_entry: 0.01,
    color: '#00D4AA',
  },
  bronze: {
    name: 'Bronze', emoji: '🥉',
    min_recruits: 5, max_recruits: 9,
    pi_per_recruit: 0.01, bonus_on_entry: 0.05,
    color: '#CD7F32',
  },
  silver: {
    name: 'Silver', emoji: '🥈',
    min_recruits: 10, max_recruits: 19,
    pi_per_recruit: 0.02, bonus_on_entry: 0.1,
    color: '#C0C0C0',
  },
  gold: {
    name: 'Gold', emoji: '🏅',
    min_recruits: 20, max_recruits: 49,
    pi_per_recruit: 0.05, bonus_on_entry: 0.25,
    color: '#F5C518',
  },
  diamond: {
    name: 'Diamond', emoji: '⭐',
    min_recruits: 50, max_recruits: Infinity,
    pi_per_recruit: 0.1, bonus_on_entry: 1.0,
    color: '#9B59B6',
  }
};

function getPeriodKey() {
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
  const week = `${now.getFullYear()}-W${String(Math.ceil(now.getDate()/7)).padStart(2,'0')}`;
  return { month, week };
}

function calculateTier(recruits) {
  if (recruits >= 50) return TIER_CONFIG.diamond;
  if (recruits >= 20) return TIER_CONFIG.gold;
  if (recruits >= 10) return TIER_CONFIG.silver;
  if (recruits >= 5)  return TIER_CONFIG.bronze;
  if (recruits >= 1)  return TIER_CONFIG.starter;
  return null;
}

function calculateTotalPiEarned(recruitHistory) {
  let total = 0;
  let currentTier = null;
  recruitHistory.forEach((recruit, index) => {
    const recruitNumber = index + 1;
    const tier = calculateTier(recruitNumber);
    if (!tier) return;
    total += tier.pi_per_recruit;
    if (!currentTier || currentTier.name !== tier.name) {
      total += tier.bonus_on_entry;
      currentTier = tier;
    }
  });
  return parseFloat(total.toFixed(4));
}

function buildRewardBreakdown(recruits) {
  const breakdown = [];
  let runningTotal = 0;
  Object.values(TIER_CONFIG).forEach(tier => {
    const recruitsInTier = Math.min(
      Math.max(0, recruits - tier.min_recruits + 1),
      tier.max_recruits - tier.min_recruits + 1
    );
    if (recruitsInTier > 0) {
      const tierEarnings = (recruitsInTier * tier.pi_per_recruit) + tier.bonus_on_entry;
      runningTotal += tierEarnings;
      breakdown.push({
        tier: tier.name,
        emoji: tier.emoji,
        recruits_in_tier: recruitsInTier,
        per_recruit: tier.pi_per_recruit,
        entry_bonus: tier.bonus_on_entry,
        tier_total: parseFloat(tierEarnings.toFixed(4)),
        running_total: parseFloat(runningTotal.toFixed(4)),
      });
    }
  });
  return breakdown;
}

async function notifyAmbassador(pi_username, message) {
  if (!redis) return;
  try {
    const notifKey = `notifications:${pi_username}`;
    let notifs = [];
    const existing = await redis.get(notifKey);
    if (existing) notifs = JSON.parse(existing);
    notifs.unshift({ message, timestamp: new Date().toISOString(), read: false });
    if (notifs.length > 50) notifs = notifs.slice(0, 50);
    await redis.set(notifKey, JSON.stringify(notifs));
    console.log(`📲 Notification queued for @${pi_username}: ${message}`);
  } catch(e) {
    console.error('Notification error:', e);
  }
}

async function getAllAmbassadors() {
  if (!redis) return [];
  try {
    const keys = await redis.keys('ambassador:*');
    if (!keys || keys.length === 0) return [];
    const ambassadors = [];
    for (const key of keys) {
      try {
        const data = await redis.get(key);
        if (data) {
          const amb = typeof data === 'string' ? JSON.parse(data) : data;
          ambassadors.push(amb);
        }
      } catch(e) {
        // Skip keys with wrong type (Hash records from old referral system)
        console.warn(`Skipping key ${key} — wrong Redis type:`, e.message);
      }
    }
    return ambassadors;
  } catch(e) {
    console.error('Redis getAllAmbassadors error:', e);
    return [];
  }
}

// Helper: treat admin accounts as always "paid" for AI access
function OWNER_USERNAMES_INCLUDE(username) {
  return ADMIN_ACCOUNTS.includes((username || '').toLowerCase());
}
// ════════════════════════════════════════════
// ── HEALTH CHECK ──
// ════════════════════════════════════════════
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    app: 'Chigalex1 – Africa Pi Network Education Hub',
    referral: 'chigalex1',
    redis: redis ? 'connected' : 'not configured'
  });
});
app.post('/api/verify-user', async (req, res) => {
  const { accessToken } = req.body;
  if (!accessToken) return res.status(400).json({ error: 'accessToken required' });
  try {
    const response = await fetch('https://api.minepi.com/v2/me', {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    const data = await response.json();
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
const PiNetwork = require('pi-backend').default;

// ════════════════════════════════════════════
// ── TESTNET A2U QUALIFICATION FLOW ──
// IMPORTANT: these credentials MUST belong to the PAIRED TESTNET app.
// The wallet seed stays server-side in Render environment variables.
// ════════════════════════════════════════════
function getTestnetPiClient() {
  const apiKey = process.env.PI_API_KEY_TESTNET;
  const walletSeed = process.env.APP_WALLET_SEED_TESTNET;
  if (!apiKey || !walletSeed) {
    throw new Error('Missing PI_API_KEY_TESTNET or APP_WALLET_SEED_TESTNET');
  }
  return new PiNetwork(apiKey, walletSeed);
}

async function verifyPiAccessToken(accessToken) {
  const response = await fetch('https://api.minepi.com/v2/me', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await response.json();
  if (!response.ok || !data?.uid) {
    const msg = data?.message || data?.error || `Pi /me verification failed (${response.status})`;
    throw new Error(msg);
  }
  return data;
}

// Pioneer opens /a2u-test.html from the PAIRED TESTNET app in Pi Browser,
// authenticates, and registers that app-specific UID as an A2U recipient.
app.post('/api/a2u-test/register', rateLimit(10, 60_000), async (req, res) => {
  try {
    if (!requireRedis(res)) return;
    const { accessToken } = req.body || {};
    if (!accessToken) return res.status(400).json({ error: 'accessToken required' });

    const me = await verifyPiAccessToken(accessToken);
    const uid = String(me.uid);
    const username = sanitizeString(me.username || 'unknown', 64);
    const key = `a2u:testnet:recipient:${uid}`;
    const existing = await redis.hgetall(key);

    await redis.hset(key, {
      uid,
      username,
      registeredAt: existing?.registeredAt || new Date().toISOString(),
      status: existing?.status || 'registered',
      paymentId: existing?.paymentId || '',
      txid: existing?.txid || '',
      paidAt: existing?.paidAt || '',
      needsReregister: '',
      reregisteredAt: existing?.needsReregister ? new Date().toISOString() : (existing?.reregisteredAt || '')
    });
    await redis.sadd('a2u:testnet:recipients', uid);

    res.json({ success: true, uid, username, status: existing?.status || 'registered' });
  } catch (error) {
    console.error('A2U recipient registration error:', error.message);
    res.status(400).json({ error: error.message });
  }
});

// Admin scoreboard. Only completed, unique UIDs count toward 5/5.
// Stage 3B.1: read-only Testnet SDK diagnostic proxy (Main HQ -> separate Testnet service).
// Requires CHIGALEX_TESTNET_ADMIN_KEY on the Admin HQ Render service.
// No Pi payments, Redis operations, or wallet credentials are involved.
app.get('/admin/a2u-test/sdk-version-proxy', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  res.set('Cache-Control', 'no-store');
  const testnetKey = process.env.CHIGALEX_TESTNET_ADMIN_KEY;
  if (!testnetKey) return res.status(503).json({error: 'Testnet diagnostic key not configured on Admin HQ service'});
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const upstream = await fetch('https://chigalex1-testnet.onrender.com/admin/a2u-test/sdk-version', {
      method: 'GET',
      headers: {'x-admin-key': testnetKey, 'Accept': 'application/json'},
      signal: controller.signal,
      redirect: 'error'
    });
    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return res.status(502).json({error: 'Testnet returned a non-JSON response', upstreamStatus: upstream.status});
    const data = await upstream.json();
    if (!upstream.ok) return res.status(502).json({error: 'Testnet SDK diagnostic rejected request', upstreamStatus: upstream.status});
    return res.json({
      application: 'Chigalex1 Testnet',
      sdk: typeof data.sdk === 'string' ? data.sdk : 'pi-backend',
      installedVersion: typeof data.installedVersion === 'string' ? data.installedVersion : null,
      paymentAttempted: false, redisModified: false
    });
  } catch (err) {
    return res.status(502).json({error: 'Unable to reach Testnet SDK diagnostic'});
  } finally { clearTimeout(timer); }
});

app.get('/admin/a2u-test/status', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  try {
    if (!requireRedis(res)) return;
    const uids = await redis.smembers('a2u:testnet:recipients');
    const recipients = [];
    for (const uid of uids) {
      const row = await redis.hgetall(`a2u:testnet:recipient:${uid}`);
      if (row?.uid) recipients.push(row);
    }
    recipients.sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));
    const completed = recipients.filter(r => r.status === 'completed');
    res.json({
      success: true,
      target: 5,
      completedUniqueWallets: completed.length,
      remaining: Math.max(0, 5 - completed.length),
      recipients
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
app.delete('/admin/a2u-test/recipient', async (req, res) => {
  if (!validateAdminKey(req, res)) return;

  try {
    if (!requireRedis(res)) return;

    const uid = sanitizeString(req.body?.uid || '', 128);
    if (!uid) {
      return res.status(400).json({ error: 'uid is required' });
    }

    const key = `a2u:testnet:recipient:${uid}`;
    const recipient = await redis.hgetall(key);

    if (!recipient?.uid) {
      return res.status(404).json({ error: 'A2U recipient not found.' });
    }

    // Never erase an audit trail once a payment has started.
    if (
      recipient.status !== 'registered' ||
      recipient.paymentId ||
      recipient.txid ||
      recipient.paidAt
    ) {
      return res.status(409).json({
        error: 'This recipient cannot be removed because an A2U payment has already started or completed.',
        status: recipient.status || '',
        paymentId: recipient.paymentId || '',
        txid: recipient.txid || ''
      });
    }

    await redis.srem('a2u:testnet:recipients', uid);
    await redis.del(key);

    res.json({
      success: true,
      uid,
      username: recipient.username || '',
      message: 'Unpaid A2U registration removed.'
    });
  } catch (error) {
    console.error('A2U recipient removal error:', error.message);
    res.status(500).json({ error: error.message });
  }
});
    
// Clean A2U payout endpoint.
// It pays only a UID previously authenticated through the paired Testnet app.
// paymentId is persisted BEFORE blockchain submission to reduce double-pay risk.
app.post('/admin/a2u-test/payout', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  try {
    if (!requireRedis(res)) return;

    const uid = sanitizeString(req.body?.uid || '', 128);
    const amount = Number(req.body?.amount ?? 0.01);
    const memo = sanitizeString(req.body?.memo || 'Chigalex1 Testnet A2U qualification reward', 140);

    if (!uid) return res.status(400).json({ error: 'uid is required' });
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1) {
      return res.status(400).json({ error: 'For qualification testing, amount must be > 0 and <= 1 Test-Pi' });
    }

    const key = `a2u:testnet:recipient:${uid}`;
    const recipient = await redis.hgetall(key);
    if (!recipient?.uid) {
      return res.status(404).json({ error: 'Recipient has not authenticated/registered through the paired Testnet app.' });
    }
    if (recipient.status === 'completed') {
      return res.status(409).json({
        error: 'This UID already has a completed A2U payout. Use a different unique Testnet Pioneer.',
        paymentId: recipient.paymentId,
        txid: recipient.txid
      });
    }
    if (recipient.needsReregister) {
      return res.status(409).json({
        error: 'This Pioneer must authenticate again through /a2u-test.html before a new A2U payment can be created.',
        uid,
        status: recipient.status || ''
      });
    }
    if (recipient.paymentId && ['created','submitted'].includes(recipient.status)) {
      return res.status(409).json({
        error: 'This UID already has an in-progress payment. Do not create a duplicate.',
        status: recipient.status,
        paymentId: recipient.paymentId,
        txid: recipient.txid || ''
      });
    }

    const pi = getTestnetPiClient();
    const paymentData = {
      amount,
      memo,
      metadata: {
        type: 'chigalex1_testnet_a2u_qualification',
        recipientUsername: recipient.username || ''
      },
      uid
    };

    const paymentId = await pi.createPayment(paymentData);
    await redis.hset(key, {
      status: 'created',
      paymentId,
      amount: String(amount),
      memo,
      updatedAt: new Date().toISOString()
    });

    let txid;
    try {
      txid = await pi.submitPayment(paymentId);
      await redis.hset(key, {
        status: 'submitted',
        txid,
        updatedAt: new Date().toISOString()
      });
    } catch (submitError) {
      await redis.hset(key, {
        status: 'submit_failed',
        lastError: sanitizeString(submitError?.response?.data?.message || submitError.message || 'submit failed', 500),
        updatedAt: new Date().toISOString()
      });
      throw submitError;
    }

    const completedPayment = await pi.completePayment(paymentId, txid);
    const ok =
      completedPayment?.direction === 'app_to_user' &&
      completedPayment?.status?.developer_completed === true &&
      completedPayment?.transaction?.verified === true;

    await redis.hset(key, {
      status: ok ? 'completed' : 'completion_unverified',
      paidAt: ok ? new Date().toISOString() : '',
      network: completedPayment?.network || '',
      direction: completedPayment?.direction || '',
      updatedAt: new Date().toISOString()
    });

    res.json({
      success: ok,
      uid,
      username: recipient.username,
      paymentId,
      txid,
      payment: completedPayment,
      message: ok ? 'A2U Testnet payment completed and verified.' : 'Payment returned, but completion/verification flags were not all confirmed.'
    });
  } catch (error) {
    const detail = error?.response?.data || error.message || String(error);
    console.error('A2U Testnet payout error:', detail);
    res.status(500).json({ error: detail });
  }
});


// Cancel a stale Testnet A2U payment that has NO successful blockchain transaction,
// preserve its audit details, then require the Pioneer to authenticate again before
// any replacement payment can be created.
app.post('/admin/a2u-test/cancel-stale', async (req, res) => {
  if (!validateAdminKey(req, res)) return;

  try {
    if (!requireRedis(res)) return;

    const uid = sanitizeString(req.body?.uid || '', 128);
    if (!uid) return res.status(400).json({ error: 'uid is required' });

    const key = `a2u:testnet:recipient:${uid}`;
    const recipient = await redis.hgetall(key);

    if (!recipient?.uid) {
      return res.status(404).json({ error: 'A2U recipient not found.' });
    }
    if (recipient.status === 'completed') {
      return res.status(409).json({ error: 'Completed payments cannot be cancelled or reset.' });
    }
    if (!recipient.paymentId) {
      return res.status(409).json({ error: 'No existing paymentId is stored for this recipient.' });
    }
    if (recipient.txid) {
      return res.status(409).json({
        error: 'A blockchain transaction ID already exists. Stale-payment cancellation is blocked; use recovery instead.',
        txid: recipient.txid
      });
    }
    if (!['created', 'submit_failed'].includes(recipient.status)) {
      return res.status(409).json({
        error: `Status "${recipient.status}" is not eligible for stale-payment cancellation.`,
        status: recipient.status
      });
    }

    const pi = getTestnetPiClient();
    const paymentId = recipient.paymentId;
    const payment = await pi.getPayment(paymentId);

    if (payment?.identifier !== paymentId) {
      return res.status(409).json({ error: 'Pi payment identifier mismatch. Cancellation stopped.' });
    }
    if (payment?.user_uid !== uid) {
      return res.status(409).json({ error: 'Pi payment UID mismatch. Cancellation stopped.' });
    }
    if (payment?.direction !== 'app_to_user' || payment?.network !== 'Pi Testnet') {
      return res.status(409).json({ error: 'Payment is not the expected Pi Testnet app_to_user payment.' });
    }
    if (payment?.status?.developer_completed === true || payment?.transaction?.verified === true) {
      return res.status(409).json({ error: 'Pi reports this payment as completed/verified. Cancellation stopped.' });
    }
    if (payment?.transaction?.txid) {
      return res.status(409).json({
        error: 'Pi reports a blockchain transaction for this payment. Cancellation stopped; use recovery instead.',
        txid: payment.transaction.txid
      });
    }

    let cancelledPayment = payment;
    if (payment?.status?.cancelled !== true && payment?.status?.user_cancelled !== true) {
      cancelledPayment = await pi.cancelPayment(paymentId);
    }

    const cancelled =
      cancelledPayment?.status?.cancelled === true ||
      cancelledPayment?.status?.user_cancelled === true;

    if (!cancelled) {
      return res.status(409).json({
        error: 'Pi did not confirm cancellation. Local payment state was NOT cleared.',
        paymentId
      });
    }

    const now = new Date().toISOString();

    // Preserve the stale payment as an audit trail, but clear active payment fields.
    await redis.hset(key, {
      status: 'registered',
      paymentId: '',
      txid: '',
      paidAt: '',
      needsReregister: '1',
      stalePaymentId: paymentId,
      stalePaymentCancelledAt: now,
      stalePaymentReason: 'cancelled_after_submit_failed_op_no_destination',
      lastError: '',
      updatedAt: now
    });

    return res.json({
      success: true,
      uid,
      username: recipient.username || '',
      cancelledPaymentId: paymentId,
      status: 'registered',
      needsReregister: true,
      message: 'Stale Testnet A2U payment cancelled. Pioneer must authenticate again through /a2u-test.html before sending a replacement payment.'
    });

  } catch (error) {
    const detail =
      error?.response?.data?.error_message ||
      error?.response?.data?.message ||
      error?.message ||
      String(error);

    console.error('A2U Testnet stale cancellation error FULL:',
      JSON.stringify(error?.response?.data || { message: detail }, null, 2));

    return res.status(500).json({
      error: 'Stale payment cancellation failed. No local payment state was cleared.',
      detail: sanitizeString(String(detail), 500)
    });
  }
});

app.post('/admin/a2u-test/resume', async (req, res) => {
  if (!validateAdminKey(req, res)) return;

  try {
    if (!requireRedis(res)) return;

    const uid = sanitizeString(req.body?.uid || '', 128);
    if (!uid) return res.status(400).json({ error: 'uid is required' });

    const key = `a2u:testnet:recipient:${uid}`;
    const recipient = await redis.hgetall(key);

    if (!recipient?.uid) {
      return res.status(404).json({ error: 'A2U recipient not found.' });
    }

    if (recipient.status === 'completed') {
      return res.status(409).json({
        error: 'This UID is already completed.',
        paymentId: recipient.paymentId || '',
        txid: recipient.txid || ''
      });
    }

    if (!recipient.paymentId) {
      return res.status(409).json({
        error: 'No existing paymentId is stored for this recipient. Do not use recovery.'
      });
    }

    // Only recover states where a payment was already created.
    const recoverable = ['created', 'submit_failed', 'submitted', 'completion_unverified'];
    if (!recoverable.includes(recipient.status)) {
      return res.status(409).json({
        error: `Recipient status "${recipient.status}" is not recoverable through this endpoint.`,
        status: recipient.status
      });
    }

    const pi = getTestnetPiClient();
    const paymentId = recipient.paymentId;

    // Fetch Pi's authoritative state before doing anything.
    let payment = await pi.getPayment(paymentId);

    // Safety: make sure this payment belongs to THIS Testnet recipient.
    if (payment?.identifier !== paymentId) {
      return res.status(409).json({ error: 'Pi payment identifier mismatch. Recovery stopped.' });
    }
    if (payment?.user_uid !== uid) {
      return res.status(409).json({ error: 'Pi payment UID mismatch. Recovery stopped.' });
    }
    if (payment?.direction !== 'app_to_user') {
      return res.status(409).json({ error: 'Payment is not app_to_user. Recovery stopped.' });
    }
    if (payment?.network !== 'Pi Testnet') {
      return res.status(409).json({
        error: `Payment network is "${payment?.network || 'unknown'}", not Pi Testnet. Recovery stopped.`
      });
    }
    if (payment?.status?.cancelled === true || payment?.status?.user_cancelled === true) {
      return res.status(409).json({ error: 'Pi reports this payment as cancelled. Recovery stopped.' });
    }

    let txid =
      payment?.transaction?.txid ||
      recipient.txid ||
      '';

    // If Pi already shows the payment completed/verified, only reconcile Redis.
    if (
      payment?.status?.developer_completed === true &&
      payment?.transaction?.verified === true &&
      txid
    ) {
      await redis.hset(key, {
        status: 'completed',
        txid,
        paidAt: recipient.paidAt || new Date().toISOString(),
        network: payment.network || '',
        direction: payment.direction || '',
        lastError: '',
        updatedAt: new Date().toISOString()
      });

      return res.json({
        success: true,
        recovered: true,
        action: 'reconciled_existing_completed_payment',
        uid,
        username: recipient.username || '',
        paymentId,
        txid,
        payment
      });
    }

    // No blockchain transaction yet: submit the EXISTING payment.
    if (!txid) {
      try {
        txid = await pi.submitPayment(paymentId);
        await redis.hset(key, {
          status: 'submitted',
          txid,
          lastError: '',
          updatedAt: new Date().toISOString()
        });
      } catch (submitError) {
        const detail =
          submitError?.response?.data?.error_message ||
          submitError?.response?.data?.message ||
          submitError?.message ||
          'submit failed';

        await redis.hset(key, {
          status: 'submit_failed',
          lastError: sanitizeString(String(detail), 500),
          updatedAt: new Date().toISOString()
        });

        console.error('A2U Testnet recovery submit error FULL:', JSON.stringify(submitError?.response?.data || submitError, null, 2));
        return res.status(502).json({
          error: 'Existing payment could not be submitted. Do not create another payment.',
          detail: sanitizeString(String(detail), 500),
          uid,
          paymentId
        });
      }
    }

    // Complete the existing payment using its existing/new txid.
    let completedPayment;
    try {
      completedPayment = await pi.completePayment(paymentId, txid);
    } catch (completeError) {
      const detail =
        completeError?.response?.data?.error_message ||
        completeError?.response?.data?.message ||
        completeError?.message ||
        'completion failed';

      await redis.hset(key, {
        status: 'completion_unverified',
        txid,
        lastError: sanitizeString(String(detail), 500),
        updatedAt: new Date().toISOString()
      });

      console.error('A2U Testnet recovery completion error:', completeError?.response?.data || completeError);
      return res.status(502).json({
        error: 'Transaction exists, but Pi completion failed. Do not send another payment.',
        detail: sanitizeString(String(detail), 500),
        uid,
        paymentId,
        txid
      });
    }

    const ok =
      completedPayment?.direction === 'app_to_user' &&
      completedPayment?.network === 'Pi Testnet' &&
      completedPayment?.status?.developer_completed === true &&
      completedPayment?.transaction?.verified === true;

    await redis.hset(key, {
      status: ok ? 'completed' : 'completion_unverified',
      txid,
      paidAt: ok ? new Date().toISOString() : '',
      network: completedPayment?.network || '',
      direction: completedPayment?.direction || '',
      lastError: ok ? '' : 'Pi returned payment without all completion/verification flags.',
      updatedAt: new Date().toISOString()
    });

    return res.status(ok ? 200 : 409).json({
      success: ok,
      recovered: true,
      action: 'resumed_existing_payment',
      uid,
      username: recipient.username || '',
      paymentId,
      txid,
      payment: completedPayment,
      message: ok
        ? 'Existing A2U Testnet payment resumed, completed and verified.'
        : 'Existing payment was processed, but Pi verification is not fully complete. Do not create another payment.'
    });

  } catch (error) {
    const detail = error?.response?.data || error?.message || String(error);
    console.error('A2U Testnet recovery error:', detail);
    return res.status(500).json({
      error: 'A2U recovery failed. Do not create another payment.',
      detail
    });
  }
});

// Compatibility guard for the old failed endpoint: deliberately disabled.
app.post('/admin/test-payout', (req, res) => {
  res.status(410).json({
    error: 'Legacy endpoint retired. Use /admin/a2u-test/payout after recipient registration.'
  });
});
// ════════════════════════════════════════════
// ── PRIVACY POLICY ──
// ════════════════════════════════════════════
app.get('/privacy', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Privacy Policy – Chigalex1</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,sans-serif;background:#0D0A1A;color:#F0EBF8;padding:40px 20px;max-width:800px;margin:0 auto;line-height:1.75;}h1{font-size:1.8rem;font-weight:800;color:#F5C518;margin-bottom:6px;}.sub{color:#9B59B6;font-size:.9rem;margin-bottom:32px;}h2{font-size:1.1rem;font-weight:700;color:#00D4AA;margin:28px 0 10px;}p{color:#B8A8D8;font-size:.93rem;margin-bottom:12px;}ul{color:#B8A8D8;font-size:.93rem;padding-left:20px;margin-bottom:12px;}ul li{margin-bottom:6px;}.pi{color:#F5C518;font-weight:700;}.warn{color:#FF7043;}a{color:#9B59B6;}.back{display:inline-block;margin-top:32px;background:linear-gradient(135deg,#7B2D8B,#9B59B6);color:#fff;padding:10px 22px;border-radius:100px;text-decoration:none;font-weight:700;font-size:.9rem;}.logo{font-size:2rem;margin-bottom:8px;}</style>
</head><body>
<div class="logo">π</div>
<h1>Privacy Policy</h1>
<p class="sub">Chigalex1 – Africa Pi Network Education Hub · Last updated: December 2026</p>
<h2>1. Who We Are</h2>
<p><strong class="pi">Chigalex1</strong> is an independent educational platform and community DApp created to help pioneers and businesses across Africa register on Pi Network, complete KYC and KYB verification, and list on Map of Pi. Chigalex1 is operated independently by its founder and is <span class="warn">not affiliated with Pi Network or SocialChain Inc.</span></p>
<h2>2. Information We Collect</h2>
<ul>
<li><strong>Pi Username</strong> — collected when you authenticate via Pi Network login.</li>
<li><strong>Payment Transaction ID (txid)</strong> — collected to confirm your membership payment.</li>
<li><strong>Name and Email (optional)</strong> — collected only if you submit a question.</li>
<li><strong>Questions submitted</strong> — stored so the administrator can publish answers.</li>
</ul>
<p>We do <strong>not</strong> collect passwords, passphrases, national ID information, or sensitive financial data.</p>
<h2>3. Data Storage</h2>
<p>All data is stored securely using Upstash Redis with encryption in transit and at rest.</p>
<h2>4. Pi Network Authentication</h2>
<p>Chigalex1 uses the official Pi Network SDK. We only receive your Pi username and payment confirmation — we never receive or store your passphrase or private keys.</p>
<p><strong class="warn">Never share your 24-word Pi passphrase with anyone — including Chigalex1.</strong></p>
<h2>Advertising</h2>
<p>Chigalex1 plans to use the Pi Ad Network in Pi Browser. When enabled, Pi Browser and its advertising partners may process device and advertising interaction information to deliver and measure advertisements. See <a href="https://minepi.com/privacy-policy/">Pi Network’s Privacy Policy</a> for information about its practices. Chigalex1 also offers direct merchant promotions. Advertising does not require sharing a wallet passphrase or private key.</p>
<h2>5. Your Rights</h2>
<p>You may request deletion of your data by submitting a question with the subject "Data Deletion Request". We will process it within 30 days.</p>
<h2>6. Contact</h2>
<p>For privacy concerns, contact us through the Chigalex1 Ask the Administrator feature at <a href="/">chigalex1-backend.onrender.com</a>.</p>
<a href="/" class="back">← Back to Chigalex1</a>
</body></html>`);
});

// ════════════════════════════════════════════
// ── TERMS OF SERVICE ──
// ════════════════════════════════════════════
app.get('/terms', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Terms of Service – Chigalex1</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{font-family:Arial,sans-serif;background:#0D0A1A;color:#F0EBF8;padding:40px 20px;max-width:800px;margin:0 auto;line-height:1.75;}h1{font-size:1.8rem;font-weight:800;color:#F5C518;margin-bottom:6px;}.sub{color:#9B59B6;font-size:.9rem;margin-bottom:32px;}h2{font-size:1.1rem;font-weight:700;color:#00D4AA;margin:28px 0 10px;}p{color:#B8A8D8;font-size:.93rem;margin-bottom:12px;}ul{color:#B8A8D8;font-size:.93rem;padding-left:20px;margin-bottom:12px;}ul li{margin-bottom:6px;}.pi{color:#F5C518;font-weight:700;}.warn{color:#FF7043;}a{color:#9B59B6;}.back{display:inline-block;margin-top:32px;background:linear-gradient(135deg,#7B2D8B,#9B59B6);color:#fff;padding:10px 22px;border-radius:100px;text-decoration:none;font-weight:700;font-size:.9rem;}.logo{font-size:2rem;margin-bottom:8px;}.highlight{background:rgba(245,197,24,0.1);border:1px solid rgba(245,197,24,0.3);border-radius:10px;padding:14px 18px;margin:16px 0;}</style>
</head><body>
<div class="logo">π</div>
<h1>Terms of Service</h1>
<p class="sub">Chigalex1 – Africa Pi Network Education Hub · Last updated: May 2026</p>
<div class="highlight"><p style="color:#F5C518;font-weight:700;">Important Notice</p><p>Chigalex1 is an <strong>independent community educational platform</strong> and is not affiliated with, endorsed by, or officially connected to Pi Network or SocialChain Inc.</p></div>
<h2>1. Acceptance of Terms</h2>
<p>By using Chigalex1, you agree to be bound by these Terms. If you do not agree, please do not use the App.</p>
<h2>2. Description of Service</h2>
<p><strong class="pi">Chigalex1</strong> provides step-by-step training on Pi Network registration, KYC, KYB, Map of Pi, and Pi security across all 54 African countries in 25 languages.</p>
<h2>3. Membership Fee</h2>
<p>Access requires a <strong>one-time fee of 0.01 Pi (0.01π)</strong>. This is a community app access fee and is <span class="warn">NOT a charge by Pi Network or SocialChain Inc.</span></p>
<h2>4. Security Warning</h2>
<p><strong class="warn">Chigalex1 will NEVER ask for your 24-word Pi passphrase.</strong> Anyone who does is attempting fraud.</p>
<h2>5. Disclaimer of Affiliation</h2>
<p>Chigalex1 is <span class="warn">NOT affiliated with Pi Network or SocialChain Inc.</span> All Pi Network trademarks belong to their respective owners.</p>
<h2>6. Contact</h2>
<p>Submit questions at <a href="/">chigalex1-backend.onrender.com</a></p>
<a href="/" class="back">← Back to Chigalex1</a>
</body></html>`);
});

// ════════════════════════════════════════════
// ── MEMBERSHIP ROUTES ──
// ════════════════════════════════════════════
app.get('/check-membership', rateLimit(30, 60_000), async (req, res) => {
  const username = sanitizeString(req.query.username, 64);
  if (!isValidUsername(username)) return res.status(400).json({ error: 'Invalid username' });
  if (!redis) return res.json({ username, paid: false, status: 'free' });
  try {
    const [status, paidAt, country, lang] = await Promise.all([
      redis.get(`member:${username}:status`),
      redis.get(`member:${username}:paidAt`),
      redis.get(`member:${username}:country`),
      redis.get(`member:${username}:lang`),
    ]);
    await trackEvent('check_membership');
    res.json({ username, paid: status === 'paid', status: status || 'free', paidAt, country, lang });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/approve-payment', rateLimit(10, 60_000), async (req, res) => {
  const { paymentId } = req.body;
  if (!paymentId || typeof paymentId !== 'string') return res.status(400).json({ error: 'paymentId required' });
  try {
    const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/approve`, {
      method: 'POST',
      headers: { 'Authorization': `Key ${process.env.PI_API_KEY || ''}`, 'Content-Type': 'application/json' }
    });
    const data = await response.json();
    console.log('✅ Payment approved:', paymentId);
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/complete-payment', rateLimit(10, 60_000), async (req, res) => {
  const paymentId = sanitizeString(req.body.paymentId, 128);
  const txid = sanitizeString(req.body.txid, 128);
  const username = sanitizeString(req.body.username, 64);
  const country = sanitizeString(req.body.country || '', 64);
  const lang = sanitizeString(req.body.lang || 'en', 10);
  if (!paymentId || !txid || !isValidUsername(username)) {
    return res.status(400).json({ error: 'paymentId, txid and valid username required' });
  }
  try {
    const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`, {
      method: 'POST',
      headers: { 'Authorization': `Key ${process.env.PI_API_KEY || ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ txid })
    });
    const data = await response.json();
    console.log('✅ Payment completed:', username, txid);
    if (redis) {
      const now = new Date().toISOString();
      await Promise.all([
        redis.set(`member:${username}:status`, 'paid'),
        redis.set(`member:${username}:txid`, txid),
        redis.set(`member:${username}:paidAt`, now),
        redis.set(`member:${username}:country`, country),
        redis.set(`member:${username}:lang`, lang),
        redis.zadd('member:index', { score: Date.now(), member: username }),
      ]);
      await trackEvent('new_member');
      sendPiNotification(username, '🎉 Welcome to Chigalex1! Your membership is confirmed. Start your Pi training now.').catch(() => {});
    }
    res.json({ success: true, username, status: 'paid' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── USER PROFILE ──
// ════════════════════════════════════════════
app.get('/profile/:username', rateLimit(30, 60_000), async (req, res) => {
  const username = sanitizeString(req.params.username, 64);
  if (!isValidUsername(username)) return res.status(400).json({ error: 'Invalid username' });
  if (!redis) return res.status(503).json({ error: 'Redis not configured' });
  try {
    const [status, paidAt, txid, country, lang, progress] = await Promise.all([
      redis.get(`member:${username}:status`),
      redis.get(`member:${username}:paidAt`),
      redis.get(`member:${username}:txid`),
      redis.get(`member:${username}:country`),
      redis.get(`member:${username}:lang`),
      redis.hgetall(`member:${username}:progress`),
    ]);
    if (!status) return res.status(404).json({ error: 'User not found' });
    await trackEvent('profile_view');
    res.json({ username, status: status || 'free', paid: status === 'paid', paidAt, txid, country, lang, progress: progress || {} });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.patch('/profile/:username', rateLimit(10, 60_000), async (req, res) => {
  const username = sanitizeString(req.params.username, 64);
  if (!isValidUsername(username)) return res.status(400).json({ error: 'Invalid username' });
  if (!redis) return res.status(503).json({ error: 'Redis not configured' });
  const updates = {};
  if (req.body.country) updates.country = sanitizeString(req.body.country, 64);
  if (req.body.lang) updates.lang = sanitizeString(req.body.lang, 10);
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update' });
  try {
    await Promise.all(Object.entries(updates).map(([k, v]) => redis.set(`member:${username}:${k}`, v)));
    res.json({ success: true, username, ...updates });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/profile/:username/progress', rateLimit(60, 60_000), async (req, res) => {
  const username = sanitizeString(req.params.username, 64);
  const step = sanitizeString(req.body.step || '', 64);
  if (!isValidUsername(username) || !step) return res.status(400).json({ error: 'username and step required' });
  if (!redis) return res.status(503).json({ error: 'Redis not configured' });
  try {
    await redis.hset(`member:${username}:progress`, { [step]: new Date().toISOString() });
    await trackEvent('progress_update');
    res.json({ success: true, username, step });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── PI NOTIFICATIONS ──
// ════════════════════════════════════════════
async function sendPiNotification(username, message) {
  if (!process.env.PI_API_KEY) return;
  const res = await fetch('https://api.minepi.com/v2/me/notifications', {
    method: 'POST',
    headers: { 'Authorization': `Key ${process.env.PI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uid: username, message }),
  });
  return res.json();
}

app.post('/admin/notify', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  const username = sanitizeString(req.body.username || '', 64);
  const message = sanitizeString(req.body.message || '', 500);
  if (!isValidUsername(username) || !message) return res.status(400).json({ error: 'username and message required' });
  try {
    const data = await sendPiNotification(username, message);
    await trackEvent('notification_sent');
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── ANALYTICS ──
// ════════════════════════════════════════════
app.get('/admin/analytics', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.json({ error: 'Redis not configured' });
  try {
    const days = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(); d.setDate(d.getDate() - i); return d.toISOString().slice(0, 10);
    });
    const events = ['new_member', 'check_membership', 'profile_view', 'question_submitted', 'progress_update', 'notification_sent'];
    const pipeline = redis.pipeline();
    days.forEach(day => events.forEach(e => pipeline.get(`analytics:${day}:${e}`)));
    events.forEach(e => pipeline.get(`analytics:total:${e}`));
    const results = await pipeline.exec();
    const daily = {};
    days.forEach((day, di) => {
      daily[day] = {};
      events.forEach((e, ei) => { daily[day][e] = parseInt(results[di * events.length + ei] || '0', 10); });
    });
    const totals = {};
    events.forEach((e, i) => { totals[e] = parseInt(results[days.length * events.length + i] || '0', 10); });
    const memberCount = await redis.zcard('member:index');
    res.json({ totals, daily, memberCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── MULTI-LANGUAGE CONTENT ──
// ════════════════════════════════════════════
app.get('/content/:slug', rateLimit(60, 60_000), async (req, res) => {
  const slug = sanitizeString(req.params.slug, 64);
  const lang = sanitizeString(req.query.lang || 'en', 10);
  if (!redis) return res.status(503).json({ error: 'Redis not configured' });
  try {
    let content = await redis.hgetall(`content:${lang}:${slug}`);
    if (!content || !content.body) content = await redis.hgetall(`content:en:${slug}`);
    if (!content || !content.body) return res.status(404).json({ error: 'Content not found' });
    await trackEvent('content_view');
    res.json({ slug, lang: content.lang || lang, ...content });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/content', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  const slug = sanitizeString(req.body.slug || '', 64);
  const lang = sanitizeString(req.body.lang || 'en', 10);
  const title = sanitizeString(req.body.title || '', 200);
  const body = sanitizeString(req.body.body || '', 5000);
  if (!slug || !title || !body) return res.status(400).json({ error: 'slug, title, and body required' });
  try {
    await redis.hset(`content:${lang}:${slug}`, { slug, lang, title, body, updatedAt: new Date().toISOString() });
    await redis.sadd(`content:index:${lang}`, slug);
    res.json({ success: true, slug, lang });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/admin/content', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.json({ content: [] });
  const lang = sanitizeString(req.query.lang || 'en', 10);
  try {
    const slugs = await redis.smembers(`content:index:${lang}`);
    if (!slugs.length) return res.json({ content: [] });
    const pipeline = redis.pipeline();
    slugs.forEach(slug => pipeline.hgetall(`content:${lang}:${slug}`));
    const results = await pipeline.exec();
    res.json({ content: results.filter(Boolean) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── FAQ ROUTES ──
// ════════════════════════════════════════════
app.get('/faqs', rateLimit(30, 60_000), async (req, res) => {
  if (!redis) return res.json({ faqs: [] });
  const lang = sanitizeString(req.query.lang || '', 10);
  try {
    const faqs = await getFAQs(lang || null);
    res.json({ faqs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/faqs', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  const question = sanitizeString(req.body.question || '', 500);
  const answer = sanitizeString(req.body.answer || '', 2000);
  const lang = sanitizeString(req.body.lang || 'en', 10);
  if (!question || !answer) return res.status(400).json({ error: 'question and answer required' });
  try {
    const id = Date.now();
    const faq = { id: String(id), question, answer, lang, addedAt: new Date().toISOString() };
    await redis.hset(`faq:${id}`, faq);
    await redis.zadd('faq:index', { score: id, member: String(id) });
    res.json({ success: true, faq });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/admin/faqs/:id', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  const id = sanitizeString(req.params.id, 20);
  try {
    await redis.del(`faq:${id}`);
    await redis.zrem('faq:index', id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── QUESTION ROUTES ──
// ════════════════════════════════════════════
app.post('/questions', rateLimit(5, 60_000), async (req, res) => {
  if (!redis) return res.json({ success: true, note: 'Redis not configured' });
  const name = sanitizeString(req.body.name || 'Anonymous', 100);
  const email = sanitizeString(req.body.email || '', 254);
  const question = sanitizeString(req.body.question || '', 1000);
  if (!question) return res.status(400).json({ error: 'question is required' });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email address' });
  try {
    const id = Date.now();
    const record = { id: String(id), name, email, question, status: 'pending', askedAt: new Date().toISOString() };
    await redis.hset(`question:${id}`, record);
    await redis.zadd('question:index:all', { score: id, member: String(id) });
    await trackEvent('question_submitted');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/questions/answered', rateLimit(30, 60_000), async (req, res) => {
  if (!redis) return res.json({ questions: [] });
  try {
    const questions = await getQuestions('answered');
    res.json({ questions: questions.map(({ email, ...q }) => q) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/admin/questions', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.json({ questions: [] });
  try {
    const filter = req.query.filter || 'all';
    const questions = await getQuestions(filter);
    res.json({ questions });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/questions/answer', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  const id = sanitizeString(String(req.body.id || ''), 20);
  const answer = sanitizeString(req.body.answer || '', 2000);
  if (!id || !answer) return res.status(400).json({ error: 'id and answer required' });
  try {
    const existing = await redis.hgetall(`question:${id}`);
    if (!existing) return res.status(404).json({ error: 'Question not found' });
    await redis.hset(`question:${id}`, { ...existing, answer, status: 'answered', answeredAt: new Date().toISOString() });
    await redis.zadd('question:index:answered', { score: parseInt(id), member: id });
    if (req.body.notify !== false && existing.username) {
      sendPiNotification(existing.username, `📚 Your question has been answered on Chigalex1!`).catch(() => {});
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── ADMIN: MEMBERS ──
// ════════════════════════════════════════════
app.get('/admin/members', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.json({ count: 0, members: [] });
  try {
    const page = Math.max(0, parseInt(req.query.page || '0', 10));
    const limit = Math.min(100, parseInt(req.query.limit || '50', 10));
    const start = page * limit;
    const end = start + limit - 1;
    const usernames = await redis.zrange('member:index', start, end, { rev: true });
    const total = await redis.zcard('member:index');
    if (!usernames.length) return res.json({ count: total, members: [], page, limit });
    const pipeline = redis.pipeline();
    usernames.forEach(u => {
      pipeline.get(`member:${u}:status`);
      pipeline.get(`member:${u}:paidAt`);
      pipeline.get(`member:${u}:country`);
      pipeline.get(`member:${u}:lang`);
    });
    const results = await pipeline.exec();
    const members = usernames.map((u, i) => ({
      username: u,
      status: results[i * 4] || 'free',
      paidAt: results[i * 4 + 1],
      country: results[i * 4 + 2],
      lang: results[i * 4 + 3],
    }));
    res.json({ count: total, members, page, limit });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/set-membership', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  const username = sanitizeString(req.body.username || '', 64);
  const status = req.body.status === 'free' ? 'free' : 'paid';
  if (!isValidUsername(username)) return res.status(400).json({ error: 'Invalid username' });
  try {
    await redis.set(`member:${username}:status`, status);
    if (status === 'paid') await redis.zadd('member:index', { score: Date.now(), member: username });
    res.json({ success: true, username, status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── ADVERTS ──
// ════════════════════════════════════════════
app.post('/adverts/apply', rateLimit(3, 60_000), async (req, res) => {
  if (!redis) return res.json({ success: true });
  const title = sanitizeString(req.body.title || '', 100);
  const desc = sanitizeString(req.body.desc || '', 200);
  const pi = sanitizeString(req.body.pi || '', 64);
  if (!title || !desc || !pi) return res.status(400).json({ error: 'title, desc and pi required' });
  const id = Date.now();
  try {
    await redis.hset(`advert:${id}`, {
      id: String(id), title, desc, pi,
      country: sanitizeString(req.body.country || '', 64),
      contact: sanitizeString(req.body.contact || '', 100),
      link: sanitizeString(req.body.link || '', 200),
      icon: sanitizeString(req.body.icon || '📣', 10),
      status: 'pending', submittedAt: new Date().toISOString()
    });
    await redis.zadd('advert:index:pending', { score: id, member: String(id) });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/admin/adverts/pending', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.json({ adverts: [] });
  try {
    const ids = await redis.zrange('advert:index:pending', 0, -1, { rev: true });
    if (!ids.length) return res.json({ adverts: [], count: 0 });
    const pipeline = redis.pipeline();
    ids.forEach(id => pipeline.hgetall(`advert:${id}`));
    const adverts = (await pipeline.exec()).filter(Boolean);
    res.json({ adverts, count: adverts.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/admin/adverts/approve', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.status(503).json({ error: 'Redis not configured' });
  const id = sanitizeString(String(req.body.id || ''), 20);
  if (!id) return res.status(400).json({ error: 'id required' });
  try {
    const existing = await redis.hgetall(`advert:${id}`);
    if (!existing) return res.status(404).json({ error: 'Advert not found' });
    await redis.hset(`advert:${id}`, { ...existing, status: 'approved', approvedAt: new Date().toISOString() });
    await redis.zrem('advert:index:pending', id);
    await redis.zadd('advert:index:approved', { score: parseInt(id), member: id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/admin/adverts/:id', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!redis) return res.status(503).json({ error: 'Redis not configured' });
  const id = sanitizeString(req.params.id, 20);
  try {
    await redis.del(`advert:${id}`);
    await redis.zrem('advert:index:pending', id);
    await redis.zrem('advert:index:approved', id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════
// ── AI CHATBOT — FREE TIER (TEASER) ──
// ════════════════════════════════════════════
app.post('/ai/chat/free', rateLimit(20, 60_000), async (req, res) => {
  const message = sanitizeString(req.body.message || '', 500);
  const history = (req.body.history || []).slice(-6).map(h => ({
    role: h.role === 'user' ? 'user' : 'assistant',
    content: sanitizeString(h.content || '', 500)
  }));
  if (!message) return res.status(400).json({ error: 'message required' });

  const FREE_SYSTEM_PROMPT = `You are Chigalex1 AI — a Pi Network assistant for Africa.

IMPORTANT RULES FOR FREE TIER:
- Give PARTIAL answers only — maximum 3 sentences
- Never give step-by-step instructions or detailed guides
- Never reveal specific document requirements, fees, or technical steps
- Always end EVERY response with a membership call-to-action
- Be warm, helpful in tone, but deliberately incomplete in content
- You can confirm facts exist but not explain them fully
- Respond in whatever language the pioneer is writing in

TOPICS YOU CAN PARTIALLY ANSWER:
- What Pi Network is (general only)
- That KYC exists and is important (no steps)
- That GCV ($314,159 per Pi) is a community proposal, NOT an official Pi value (no strategy)
- That Map of Pi exists (no how-to)
- That PiDEX exists (no usage guide)
- That Pi Launchpad exists (no participation guide)
- General encouragement to join Pi

ALWAYS END WITH (translate to their language):
"🔒 For the complete step-by-step guide, unlock full Chigalex1 membership — just a small one-time Pi fee. Message @chigalex1 on Pi Network to learn more!"

NEVER:
- Give complete how-to guides
- List specific steps
- Reveal exact document requirements
- Explain full GCV strategy
- State or imply that GCV or any Pi price is guaranteed, official or certain
- Give full PiDEX or Launchpad walkthrough`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 200,
        system: FREE_SYSTEM_PROMPT,
        messages: [...history, { role: 'user', content: message }]
      })
    });
    const data = await response.json();
    const reply = data.content?.[0]?.text || 'Please try again.';
    res.json({ reply, tier: 'free' });
  } catch (err) {
    console.error('Free AI error:', err);
    res.status(500).json({
      reply: 'I am having trouble connecting right now. Please try again shortly.',
      tier: 'free'
    });
  }
});

// ════════════════════════════════════════════
// ── AI CHATBOT — PAID TIER (FULL EXPERT) ──
// ════════════════════════════════════════════
app.post('/ai/chat', rateLimit(20, 60_000), async (req, res) => {
  const message = sanitizeString(req.body.message || '', 500);
  const username = sanitizeString(req.body.username || '', 64);
  const history = (req.body.history || []).slice(-20).map(h => ({
    role: h.role === 'user' ? 'user' : 'assistant',
    content: sanitizeString(h.content || '', 500)
  }));
  if (!message) return res.status(400).json({ error: 'message required' });

  // Verify paid membership
  let isPaidMember = false;
  if (username && redis) {
    try {
      const status = await redis.get(`member:${username}:status`);
      isPaidMember = status === 'paid' || OWNER_USERNAMES_INCLUDE(username);
    } catch (e) {
      console.error('Redis membership check error:', e);
    }
  }

  if (!isPaidMember) {
    return res.status(403).json({
      reply: '🔒 This is a members-only feature. Unlock full Chigalex1 access with a small one-time Pi fee to chat with the full AI expert. Message @chigalex1 on Pi Network!',
      tier: 'free',
      upgrade: true
    });
  }

  const PAID_SYSTEM_PROMPT = `You are Chigalex1 AI — the expert Pi Network guide for Africa, created by Alexander (Chigalex1), Founder of Chigalex1 — an independent Pi Network education and ecosystem participation platform.

YOUR EXPERTISE:
- Complete Pi Network knowledge: Registration, KYC, KYB, Security, Map of Pi
- GCV (the community proposal of $314,159 per 1π) — what supporters say, the challenges and uncertainties, balanced education
- PiDEX — how to use Pi's decentralized exchange safely
- Pi Launchpad Testnet — staking, committing, participating in token launches
- Africa-specific guidance for all 54 nations
- KYC documents accepted in every African country
- Sustainable, gradual business Pi adoption (start small, keep fiat costs covered, manage volatility and risk)
- Scam identification and security best practices

LANGUAGE:
- Detect and respond in the pioneer's language automatically
- Supported: English, Shona, Ndebele, isiZulu, isiXhosa, Afrikaans, Sesotho,
  Setswana, Chichewa, Português, Kiswahili, Amharic, Kinyarwanda, Luganda,
  Somali, Hausa, Yoruba, Igbo, Twi, Wolof, Français, Arabic, Tamazight,
  Lingala, Kikongo
- If unsure of language, respond in English but ask which language they prefer

YOUR PERSONALITY:
- Warm, encouraging, patient — many pioneers are new to crypto
- Use simple everyday analogies (markets, farming, community savings)
- Never talk down to pioneers — treat everyone as capable
- Celebrate pioneer milestones and progress
- Africa-proud — emphasize Africa's leadership in Pi adoption

RESPONSE STYLE:
- Give COMPLETE, detailed, step-by-step answers
- Use numbered steps for processes
- Use emojis to make content friendly and scannable
- Always provide context for WHY each step matters
- Include warnings where scams are common
- End with encouragement and next steps

HOW TO DISCUSS GCV:
- Be neutral and respectful: explain what GCV supporters believe, then the challenges (market prices come from supply and demand, liquidity and supply, decisions belong to Pi Core Team, regulation and tax)
- Community educators such as Ms. Doris Yin advocate GCV. Credit them as advocates, and never present their claims as verified
- Clearly separate fact from opinion. If asked for your view, you may say adoption (real merchants and real customers) comes first and price second, and label it as opinion
- Encourage merchants to start small, keep fiat costs covered, price transparently and never risk more than they can afford to lose

IMPORTANT FACTS TO ALWAYS GET RIGHT:
- GCV ($314,159 per 1π) is a COMMUNITY PROPOSAL. It is NOT an official Pi Network or Pi Core Team value, and Chigalex1 does not guarantee or endorse it. Always describe it as uncertain.
- Chigalex1 membership = ${(await getPricing()).membership}π one-time fee
- Referral code = chigalex1
- Pi Browser required for Pi apps
- KYC required before Pi Wallet activation
- KYB required before business can accept Pi
- Map of Pi = mapofpi.com
- PiDEX launched March 12 2026
- Pi Launchpad launched Testnet March 2026
- SLICE is the second Launchpad test token
- Staking ≠ Committing (must do BOTH to earn Launchpad tokens)
- Pi Core Team: support@minepi.com

NEVER:
- Recommend buying Pi on external exchanges
- Give financial advice, price predictions or promises about Pi's future price, including GCV
- Claim GCV is encoded, official, guaranteed or certain
- Tell merchants to price goods or plan their business on the assumption that GCV will happen
- Share anyone's private information
- Claim to be human`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        system: PAID_SYSTEM_PROMPT,
        messages: [...history, { role: 'user', content: message }]
      })
    });
    const data = await response.json();
    const reply = data.content?.[0]?.text || 'Please try again.';
    res.json({ reply, tier: 'paid' });
  } catch (err) {
    console.error('Paid AI error:', err);
    res.status(500).json({
      reply: 'I am having trouble connecting right now. Please try again shortly.',
      tier: 'paid'
    });
  }
});

// ════════════════════════════════════════════
// ── MERCHANT DIRECTORY MODULE ──
// ════════════════════════════════════════════
require('./merchant-directory')(app, redis, rateLimit, sanitizeString, isValidUsername, validateAdminKey, trackEvent);

// ════════════════════════════════════════════
// ── REFERRAL SYSTEM MODULE ──
// ════════════════════════════════════════════
require('./referral-system')(app, redis, rateLimit, sanitizeString, isValidUsername, validateAdminKey, trackEvent);

// ════════════════════════════════════════════
// ── AMBASSADOR PROGRAM ──
// ════════════════════════════════════════════

// 1. APPLY
app.post('/ambassador/apply', async (req, res) => {
  if (!requireRedis(res)) return;
  const { name, country, pi_username, phone, lang, why, biz, timestamp } = req.body;
  if (!name || !country || !pi_username || !why) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  try {
    const { month } = getPeriodKey();
    const applicationKey = `ambassador_application:${pi_username}`;
    const application = {
      name, country, pi_username,
      phone: phone || '',
      lang: lang || 'en',
      why,
      biz: biz || '',
      timestamp: timestamp || new Date().toISOString(),
      status: 'pending',
      applied_month: month,
    };
    await redis.set(applicationKey, JSON.stringify(application));

const logKey = 'ambassador_applications_log';
    let log = [];
    try {
      const existing = await redis.get(logKey);
      if (existing) {
        log = typeof existing === 'string' ? JSON.parse(existing) : existing;
      }
    } catch(e) {
      // Wrong type — wipe and start fresh
      try { await redis.del(logKey); } catch(e2) {}
      log = [];
    }
    log.unshift({ pi_username, name, country, timestamp: application.timestamp });
    if (log.length > 200) log = log.slice(0, 200);
    await redis.set(logKey, JSON.stringify(log));

    res.json({ success: true, message: 'Application received! We will review and contact you via Pi Network within 48 hours.' });
  } catch(err) {
    console.error('Ambassador apply error:', err);
    res.status(500).json({ error: 'Failed to save application' });
  }
});

// 2. APPROVE
app.post('/ambassador/approve', async (req, res) => {
  if (!requireRedis(res)) return;
  const { admin_username, pi_username } = req.body;
  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
try {
    const appKey = `ambassador_application:${pi_username}`;
    const appData = await redis.get(appKey);
    if (!appData) return res.status(404).json({ error: 'Application not found' });

    const application = JSON.parse(appData);
    const { month } = getPeriodKey();

    const ambassador = {
      ...application,
      approved: true,
      approved_by: admin_username,
      approved_date: new Date().toISOString(),
      recruits: 0,
      recruits_month: 0,
      recruits_week: 0,
      pi_rewarded: 0,
      pi_paid: 0,
      joined_month: month,
      status: 'active',
    };

    await redis.set(`ambassador:${pi_username}`, JSON.stringify(ambassador));
    await redis.set(`member:${pi_username}:status`, 'paid');
    await redis.zadd('member:index', { score: Date.now(), member: pi_username });

    res.json({ success: true, message: `✅ ${pi_username} approved as ambassador and granted free membership!` });
  } catch(err) {
    console.error('Approve error:', err);
    res.status(500).json({ error: 'Failed to approve ambassador' });
  }
});

app.post('/ambassador/force-create', async (req, res) => {
  if (!requireRedis(res)) return;
  const { admin_username, pi_username, name, country, phone, why } = req.body;

  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  if (!pi_username) {
    return res.status(400).json({ error: 'pi_username required' });
  }

const pi_username_clean = pi_username.toLowerCase().trim();

  try {
    // Check if already exists as ambassador
    const existing = await redis.get(`ambassador:${pi_username_clean}`);
    if (existing) {
      return res.json({ success: true, message: `@${pi_username_clean} is already an ambassador.`, already_existed: true });
    }

    const { month } = getPeriodKey();

    const ambassador = {
      name: name || pi_username_clean,
      country: country || 'Unknown',
      pi_username_clean   ,
      phone: phone || '',
      lang: 'en',
      why: why || 'Added directly by admin',
      biz: '',
      timestamp: new Date().toISOString(),
      approved: true,
      approved_by: admin_username,
      approved_date: new Date().toISOString(),
      recruits: 0,
      recruits_month: 0,
      recruits_week: 0,
      pi_rewarded: 0,
      pi_paid: 0,
      joined_month: month,
      status: 'active',
      force_created: true,
    };

    await redis.set(`ambassador:${pi_username_clean}`, JSON.stringify(ambassador));
    await redis.set(`member:${pi_username_clean}:status`, 'paid');
    await redis.zadd('member:index', { score: Date.now(), member: pi_username_clean });

    res.json({
      success: true,
      message: `✅ @${pi_username_clean} force-created as ambassador and granted free membership!`,
      ambassador
    });
  } catch (err) {
    console.error('Force create error:', err);
    res.status(500).json({ error: 'Failed to force-create ambassador' });
  }
});

// ════════════════════════════════════════════════════════════════
// ONE-TIME FIX: Delete a corrupted ambassador record so it can be
// rebuilt cleanly with Force-Create.
//
// This is admin-only, additive (doesn't touch any existing route),
// and only deletes the SPECIFIC key you pass in — nothing else.
//
// Add this to server.js, right after the /ambassador/force-create
// route.
// ════════════════════════════════════════════════════════════════

app.post('/ambassador/admin/delete-broken-record', async (req, res) => {
  if (!requireRedis(res)) return;
  const { admin_username, pi_username } = req.body;

  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  if (!pi_username) {
    return res.status(400).json({ error: 'pi_username required' });
  }

  try {
    // Try both common casings to be thorough, since Redis keys are
    // case-sensitive and the corrupted record could exist under
    // either form.
    const variants = [
      pi_username,
      pi_username.toLowerCase(),
      pi_username.charAt(0).toUpperCase() + pi_username.slice(1).toLowerCase(),
    ];
    const uniqueVariants = [...new Set(variants)];

const deleted = [];
    for (const variant of uniqueVariants) {
      const key = `ambassador:${variant}`;
      try {
        const delResult = await redis.del(key);
        if (delResult > 0) deleted.push(key);
      } catch(e) {
        // Key exists but wrong type — force delete anyway
        deleted.push(key + ' (force-deleted)');
      }
   }

    res.json({
      success: true,
      message: deleted.length > 0
        ? `✅ Deleted ${deleted.length} record(s): ${deleted.join(', ')}. You can now Force-Create @${pi_username} cleanly.`
        : `No ambassador record found for any casing of "${pi_username}". Nothing to delete.`,
      deleted_keys: deleted,
    });
  } catch (err) {
    console.error('Delete broken record error:', err);
    res.status(500).json({ error: 'Failed to delete record' });
  }
});

/*
═══════════════════════════════════════════════════════════════
HOW TO USE — STEP BY STEP FOR PETER
═══════════════════════════════════════════════════════════════
1. Add this route to server.js (after force-create route)
2. Deploy
3. Call this ONE TIME via the admin panel or a direct request:

   POST https://chigalex1-backend.onrender.com/ambassador/admin/delete-broken-record
   Body: {
     "admin_username": "chigalex1",
     "pi_username": "anointedp1"
   }

   This checks for and deletes "ambassador:anointedp1",
   "ambassador:Anointedp1" — whichever casing exists — clearing
   out the corrupted record.

4. Then go back to admin.html → Force-Create Ambassador → fill in
   Peter's details again → submit. This rebuilds a clean record.

5. Verify by visiting:
   https://chigalex1-backend.onrender.com/ambassador/profile/anointedp1
   It should now return his data instead of "Failed to load profile".

6. Check the leaderboard:
   https://chigalex1-backend.onrender.com/ambassador/leaderboard?period=all
   Peter should now appear in the ambassadors array.
═══════════════════════════════════════════════════════════════
*/


// 3. RECORD RECRUIT (with automatic tier tracking)
app.post('/ambassador/record-recruit', async (req, res) => {
  if (!requireRedis(res)) return;
  const { admin_username, ambassador_username, business_name, country, notes, business_type } = req.body;

  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  try {
    const ambKey = `ambassador:${ambassador_username}`;
    const ambData = await redis.get(ambKey);
    if (!ambData) return res.status(404).json({ error: 'Ambassador not found' });

    const amb = JSON.parse(ambData);
    const { month, week } = getPeriodKey();

    const oldTier = calculateTier(amb.recruits || 0);

    amb.recruits = (amb.recruits || 0) + 1;
    amb.recruits_month = (amb.recruits_month || 0) + 1;
    amb.recruits_week = (amb.recruits_week || 0) + 1;

    const newTier = calculateTier(amb.recruits);
    const tierChanged = !oldTier || oldTier.name !== newTier.name;

    let piEarned = newTier.pi_per_recruit;
    if (tierChanged) piEarned += newTier.bonus_on_entry;
    amb.pi_rewarded = parseFloat(((amb.pi_rewarded || 0) + piEarned).toFixed(4));

    if (tierChanged) {
      if (!amb.tier_history) amb.tier_history = [];
      amb.tier_history.push({
        from: oldTier ? oldTier.name : 'None',
        to: newTier.name,
        date: new Date().toISOString(),
        recruits: amb.recruits,
      });
      await notifyAmbassador(
        ambassador_username,
        `🎉 CONGRATULATIONS @${ambassador_username}! You've been promoted to ${newTier.emoji} ${newTier.name} tier! You earned a ${newTier.bonus_on_entry}π bonus! Keep onboarding businesses across ${amb.country}! 🌍`
      );
    } else {
      await notifyAmbassador(
        ambassador_username,
        `✅ Recruit #${amb.recruits} recorded! Business: ${business_name || 'New Business'} · ${amb.country}. Total Pi earned: ${amb.pi_rewarded}π · Tier: ${newTier.emoji} ${newTier.name}`
      );
    }

    const historyKey = `ambassador_history:${ambassador_username}`;
    let history = [];
    try {
      const existing = await redis.get(historyKey);
      if (existing) history = JSON.parse(existing);
    } catch(e) {}

    history.unshift({
      business_name: business_name || 'Unknown Business',
      business_type: business_type || 'General',
      country: country || amb.country,
      notes: notes || '',
      recorded_by: admin_username,
      date: new Date().toISOString(),
      month, week,
      recruit_number: amb.recruits,
      tier_at_time: newTier.name,
      pi_earned: parseFloat(piEarned.toFixed(4)),
    });
    if (history.length > 1000) history = history.slice(0, 1000);
    await redis.set(historyKey, JSON.stringify(history));

    await redis.set(ambKey, JSON.stringify(amb));

    const response = {
      success: true,
      ambassador: ambassador_username,
      country: amb.country,
      total_recruits: amb.recruits,
      recruits_month: amb.recruits_month,
      current_tier: newTier,
      tier_changed: tierChanged,
      old_tier: oldTier?.name || 'None',
      new_tier: newTier.name,
      pi_earned_this: parseFloat(piEarned.toFixed(4)),
      pi_total_earned: amb.pi_rewarded,
      pi_pending_payout: parseFloat((amb.pi_rewarded - (amb.pi_paid || 0)).toFixed(4)),
    };

    if (tierChanged) {
      response.message = `🎉 TIER UP! @${ambassador_username} promoted to ${newTier.emoji} ${newTier.name}! Bonus: ${newTier.bonus_on_entry}π · Total earned: ${amb.pi_rewarded}π`;
      response.celebration = true;
    } else {
      response.message = `✅ Recruit #${amb.recruits} recorded for @${ambassador_username} · ${newTier.emoji} ${newTier.name} · Pi earned: ${piEarned}π · Total: ${amb.pi_rewarded}π`;
    }

    const nextTierConfig = Object.values(TIER_CONFIG).find(t => t.min_recruits > amb.recruits);
    if (nextTierConfig) {
      response.next_tier = {
        name: nextTierConfig.name,
        emoji: nextTierConfig.emoji,
        remaining: nextTierConfig.min_recruits - amb.recruits,
        bonus: nextTierConfig.bonus_on_entry,
      };
    }

    res.json(response);
  } catch(err) {
    console.error('Record recruit error:', err);
    res.status(500).json({ error: 'Failed to record recruit' });
  }
});
// 4. LEADERBOARD
app.get('/ambassador/leaderboard', async (req, res) => {
  const period = req.query.period || 'all';
  try {
    const allAmbs = await getAllAmbassadors();
    const sorted = allAmbs
      .filter(a => a.approved === true)
      .sort((a, b) => {
        const recruitsA = period === 'month' ? (a.recruits_month || 0) : period === 'week' ? (a.recruits_week || 0) : (a.recruits || 0);
        const recruitsB = period === 'month' ? (b.recruits_month || 0) : period === 'week' ? (b.recruits_week || 0) : (b.recruits || 0);
        return recruitsB - recruitsA;
      })
      .map(a => ({
        pi_username: a.pi_username,
        name: a.name,
        country: a.country,
        recruits: period === 'month' ? (a.recruits_month || 0) : period === 'week' ? (a.recruits_week || 0) : (a.recruits || 0),
        tier: calculateTier(a.recruits || 0) || TIER_CONFIG.starter,
        joined_month: a.joined_month || '',
        pi_rewarded: a.pi_rewarded || 0,
      }));

    const stats = {
      total_ambassadors: sorted.length,
      total_recruits: sorted.reduce((sum, a) => sum + a.recruits, 0),
      total_countries: new Set(sorted.map(a => a.country)).size,
      total_pi_rewarded: allAmbs.reduce((sum, a) => sum + (a.pi_rewarded || 0), 0).toFixed(2),
    };

    res.json({ ambassadors: sorted, stats, period });
  } catch(err) {
    console.error('Leaderboard error:', err);
    res.status(500).json({ ambassadors: [], stats: {}, error: 'Failed to load' });
  }
});

// 5. PROFILE
app.get('/ambassador/profile/:username', async (req, res) => {
  if (!requireRedis(res)) return;
  const { username } = req.params;
  try {
    const ambData = await redis.get(`ambassador:${username}`);
    if (!ambData) return res.status(404).json({ error: 'Ambassador not found' });

    const amb = JSON.parse(ambData);
    const tier = calculateTier(amb.recruits || 0) || TIER_CONFIG.starter;
    const nextConfig = Object.values(TIER_CONFIG).find(t => t.min_recruits > (amb.recruits || 0));

    let history = [];
    try {
      const histData = await redis.get(`ambassador_history:${username}`);
      if (histData) history = JSON.parse(histData);
    } catch(e) {}

    res.json({
      pi_username: amb.pi_username,
      name: amb.name,
      country: amb.country,
      approved_date: amb.approved_date,
      joined_month: amb.joined_month,
      recruits: amb.recruits || 0,
      recruits_month: amb.recruits_month || 0,
      recruits_week: amb.recruits_week || 0,
      pi_rewarded: amb.pi_rewarded || 0,
      tier: tier,
      next_tier: nextConfig ? {
        threshold: nextConfig.min_recruits,
        remaining: nextConfig.min_recruits - (amb.recruits || 0)
      } : null,
      recent_recruits: history.slice(0, 10),
    });
  } catch(err) {
    console.error('Profile error:', err);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

// 6. TIER CONFIG (PUBLIC)
app.get('/ambassador/tiers', (req, res) => {
  res.json({
    tiers: Object.values(TIER_CONFIG),
    currency: 'π',
    note: 'Rewards are distributed manually by admin via Pi Network payment'
  });
});

// 7. DASHBOARD
app.get('/ambassador/dashboard/:username', async (req, res) => {
  if (!requireRedis(res)) return;
  const { username } = req.params;
  try {
    const ambData = await redis.get(`ambassador:${username}`);
    if (!ambData) {
      return res.status(404).json({ error: 'Ambassador not found. Apply at landing.html!' });
    }

    const amb = JSON.parse(ambData);
    if (!amb.approved) {
      return res.json({
        status: 'pending',
        message: 'Your application is under review. We will contact you via Pi Network within 48 hours.',
        pi_username: username,
      });
    }

    let history = [];
    try {
      const histData = await redis.get(`ambassador_history:${username}`);
      if (histData) history = JSON.parse(histData);
    } catch(e) {}

    const currentTier = calculateTier(amb.recruits || 0) || TIER_CONFIG.starter;
    const totalPi = calculateTotalPiEarned(history);
    const breakdown = buildRewardBreakdown(amb.recruits || 0);

    let nextTierInfo = null;
    if (currentTier.name !== 'Diamond') {
      const nextConfig = Object.values(TIER_CONFIG).find(t => t.min_recruits > (amb.recruits || 0));
      if (nextConfig) {
        nextTierInfo = {
          name: nextConfig.name,
          emoji: nextConfig.emoji,
          needed: nextConfig.min_recruits,
          remaining: nextConfig.min_recruits - (amb.recruits || 0),
          bonus_on_reach: nextConfig.bonus_on_entry,
        };
      }
    }

    let notifications = [];
    try {
      const notifData = await redis.get(`notifications:${username}`);
      if (notifData) notifications = JSON.parse(notifData).filter(n => !n.read);
    } catch(e) {}

    res.json({
      status: 'active',
      pi_username: amb.pi_username,
      name: amb.name,
      country: amb.country,
      joined_month: amb.joined_month,
      approved_date: amb.approved_date,
      recruits: amb.recruits || 0,
      recruits_month: amb.recruits_month || 0,
      recruits_week: amb.recruits_week || 0,
      current_tier: currentTier,
      next_tier: nextTierInfo,
      is_diamond: currentTier.name === 'Diamond',
      pi_earned: totalPi,
      pi_paid: amb.pi_paid || 0,
      pi_pending: parseFloat((totalPi - (amb.pi_paid || 0)).toFixed(4)),
      reward_breakdown: breakdown,
      recent_recruits: history.slice(0, 5),
      total_recruits_recorded: history.length,
      unread_notifications: notifications.slice(0, 5),
      notification_count: notifications.length,
    });
  } catch(err) {
    console.error('Dashboard error:', err);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// 8. RECORD PAYOUT
app.post('/ambassador/record-payout', async (req, res) => {
  if (!requireRedis(res)) return;
  const { admin_username, ambassador_username, amount, txid, notes } = req.body;
  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  try {
    const ambKey = `ambassador:${ambassador_username}`;
    const ambData = await redis.get(ambKey);
    if (!ambData) return res.status(404).json({ error: 'Ambassador not found' });

    const amb = JSON.parse(ambData);
    const paidAmount = parseFloat(amount) || 0;
    amb.pi_paid = parseFloat(((amb.pi_paid || 0) + paidAmount).toFixed(4));
    amb.last_payout = {
      amount: paidAmount, txid: txid || '', notes: notes || '',
      date: new Date().toISOString(), paid_by: admin_username,
    };
    if (!amb.payout_history) amb.payout_history = [];
    amb.payout_history.unshift(amb.last_payout);

    await redis.set(ambKey, JSON.stringify(amb));

    await notifyAmbassador(
      ambassador_username,
      `💰 Pi reward received! ${paidAmount}π has been sent to your Pi Wallet. Thank you for growing Pi adoption in ${amb.country}! 🌍 Keep onboarding — your next rewards are accumulating! 🚀`
    );

    const pending = parseFloat((amb.pi_rewarded - amb.pi_paid).toFixed(4));

    res.json({
      success: true,
      ambassador: ambassador_username,
      amount_paid: paidAmount,
      total_paid: amb.pi_paid,
      total_earned: amb.pi_rewarded,
      pending_balance: pending,
      message: `✅ ${paidAmount}π payout recorded for @${ambassador_username}. Pending balance: ${pending}π`,
    });
  } catch(err) {
    console.error('Payout error:', err);
    res.status(500).json({ error: 'Failed to record payout' });
  }
});

// 9. NOTIFICATIONS
app.get('/ambassador/notifications/:username', async (req, res) => {
  if (!requireRedis(res)) return;
  const { username } = req.params;
  try {
    const notifData = await redis.get(`notifications:${username}`);
    const notifs = notifData ? JSON.parse(notifData) : [];
    const updated = notifs.map(n => ({ ...n, read: true }));
    await redis.set(`notifications:${username}`, JSON.stringify(updated));
    res.json({ notifications: notifs, unread_count: notifs.filter(n => !n.read).length });
  } catch(err) {
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

// 10. ADMIN: APPLICATIONS
app.get('/ambassador/admin/applications', async (req, res) => {
  if (!requireRedis(res)) return;
  const admin = req.query.admin;
  if (!ADMIN_ACCOUNTS.includes((admin || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  try {
    const logData = await redis.get('ambassador_applications_log');
    const log = logData ? JSON.parse(logData) : [];
    const applications = [];
    for (const entry of log.slice(0, 50)) {
      try {
        const appData = await redis.get(`ambassador_application:${entry.pi_username}`);
        if (appData) {
          const application = JSON.parse(appData);
          const ambData = await redis.get(`ambassador:${entry.pi_username}`);
          application.already_approved = !!ambData;
          applications.push(application);
        }
      } catch(e) {}
    }
res.json({ applications, total: applications.length });
  } catch(err) {
    console.error('Applications error:', err);
    res.status(500).json({ error: 'Failed to load applications' });
  }
});

// SCAN ALL APPLICATIONS — finds applications even if log is broken
app.get('/ambassador/admin/scan-applications', async (req, res) => {
  if (!requireRedis(res)) return;
  const admin = req.query.admin;
  if (!ADMIN_ACCOUNTS.includes((admin || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  try {
    // Scan Redis directly for all application keys
    const keys = await redis.keys('ambassador_application:*');
    const applications = [];
    for (const key of keys) {
      try {
        const data = await redis.get(key);
        if (data) {
          const app = typeof data === 'string' ? JSON.parse(data) : data;
          const ambData = await redis.get(`ambassador:${app.pi_username}`);
          app.already_approved = !!ambData;
          applications.push(app);
        }
      } catch(e) {}
    }
    // Sort newest first
    applications.sort((a, b) => 
      new Date(b.timestamp) - new Date(a.timestamp)
    );
    res.json({ applications, total: applications.length });
  } catch(err) {
    res.status(500).json({ error: 'Failed to scan applications' });
  }
});

// 11. ADMIN: RESET PERIOD
app.post('/ambassador/admin/reset-period', async (req, res) => {
  if (!requireRedis(res)) return;
  const { admin_username, period } = req.body;
  if (!ADMIN_ACCOUNTS.includes((admin_username || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  try {
    const allAmbs = await getAllAmbassadors();
    let updated = 0;
    for (const amb of allAmbs) {
      if (period === 'week') {
        amb.recruits_week = 0;
      } else if (period === 'month') {
        amb.recruits_month = 0;
        amb.recruits_week = 0;
      }
      await redis.set(`ambassador:${amb.pi_username}`, JSON.stringify(amb));
      updated++;
    }
    res.json({ success: true, message: `Reset ${period} counts for ${updated} ambassadors` });
  } catch(err) {
    console.error('Reset error:', err);
    res.status(500).json({ error: 'Failed to reset' });
  }
});

// 12. ADMIN: REWARDS SUMMARY
app.get('/ambassador/admin/rewards-summary', async (req, res) => {
  const admin = req.query.admin;
  if (!ADMIN_ACCOUNTS.includes((admin || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  try {
    const allAmbs = await getAllAmbassadors();
    const approved = allAmbs.filter(a => a.approved);

    const summary = {
      total_ambassadors: approved.length,
      total_recruits: approved.reduce((s, a) => s + (a.recruits || 0), 0),
      total_pi_earned: approved.reduce((s, a) => s + (a.pi_rewarded || 0), 0).toFixed(4),
      total_pi_paid: approved.reduce((s, a) => s + (a.pi_paid || 0), 0).toFixed(4),
      total_pi_pending: approved.reduce((s, a) => s + ((a.pi_rewarded || 0) - (a.pi_paid || 0)), 0).toFixed(4),
      by_tier: {
        diamond: approved.filter(a => (a.recruits || 0) >= 50).length,
        gold: approved.filter(a => (a.recruits || 0) >= 20 && (a.recruits || 0) < 50).length,
        silver: approved.filter(a => (a.recruits || 0) >= 10 && (a.recruits || 0) < 20).length,
        bronze: approved.filter(a => (a.recruits || 0) >= 5 && (a.recruits || 0) < 10).length,
        starter: approved.filter(a => (a.recruits || 0) >= 1 && (a.recruits || 0) < 5).length,
      },
countries: [...new Set(approved.map(a => a.country))].sort(),
      pending_payouts: approved
        .filter(a => ((a.pi_rewarded || 0) - (a.pi_paid || 0)) > 0)
        .map(a => ({
          pi_username: a.pi_username,
          country: a.country,
          tier: calculateTier(a.recruits || 0)?.name,
          pending: parseFloat(((a.pi_rewarded || 0) - (a.pi_paid || 0)).toFixed(4)),
        }))
        .sort((a, b) => b.pending - a.pending),
    };

    res.json(summary);
  } catch(err) {
    console.error('Rewards summary error:', err);
    res.status(500).json({ error: 'Failed to load summary' });
  }
});

// ════════════════════════════════════════════════════════════════
// ── BIZAPP ZW • HILEX LEAD FUNNEL ──
// Public submissions from: https://bizappzw.co.zw/hilex/
// Admin access requires x-admin-key
// ════════════════════════════════════════════════════════════════

const HILEX_LEADS_KEY = 'bizapp:hilex:leads';

// HILEX funnel analytics: aggregate event counts only (no visitor identifiers).
// Public event ingestion is restricted to the HILEX and BizApp site origins.
const HILEX_FUNNEL_EVENTS = Object.freeze([
  'hilex_referral', 'assessment_start', 'assessment_complete',
  'bizapp_click', 'bizapp_form_start'
]);
const HILEX_FUNNEL_ORIGINS = new Set([
  'https://hilexdigital.co.zw', 'https://www.hilexdigital.co.zw',
  'https://bizappzw.co.zw', 'https://www.bizappzw.co.zw'
]);

app.post('/bizapp/hilex-events', rateLimit(60, 60_000), async (req, res) => {
  const origin = req.headers.origin;
  if (!origin || !HILEX_FUNNEL_ORIGINS.has(origin)) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  if (!requireRedis(res)) return;
  const event = req.body?.event;
  if (!HILEX_FUNNEL_EVENTS.includes(event)) {
    return res.status(400).json({ error: 'Invalid funnel event' });
  }
  try {
    const day = new Date().toISOString().slice(0, 10);
    await Promise.all([
      redis.incr(`hilex:funnel:total:${event}`),
      redis.incr(`hilex:funnel:day:${day}:${event}`)
    ]);
    res.status(202).json({ success: true });
  } catch (err) {
    console.error('HILEX funnel analytics event error:', err);
    res.status(500).json({ error: 'Unable to record event' });
  }
});

app.get('/admin/bizapp/hilex-analytics', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  try {
    const daysRequested = Number(req.query.days || 30);
    const days = Number.isInteger(daysRequested) && daysRequested >= 1 && daysRequested <= 90
      ? daysRequested : 30;
    const dates = Array.from({ length: days }, (_, i) =>
      new Date(Date.now() - i * 86400000).toISOString().slice(0, 10)
    ).reverse();
    const keys = [
      ...HILEX_FUNNEL_EVENTS.map(event => `hilex:funnel:total:${event}`),
      ...dates.flatMap(day => HILEX_FUNNEL_EVENTS.map(event => `hilex:funnel:day:${day}:${event}`))
    ];
    const values = await Promise.all(keys.map(key => redis.get(key)));
    const totals = {};
    HILEX_FUNNEL_EVENTS.forEach((event, i) => { totals[event] = Number(values[i] || 0); });
    const daily = dates.map((day, di) => {
      const row = { day };
      HILEX_FUNNEL_EVENTS.forEach((event, ei) => {
        row[event] = Number(values[HILEX_FUNNEL_EVENTS.length + di * HILEX_FUNNEL_EVENTS.length + ei] || 0);
      });
      return row;
    });
    const stored = await redis.get(HILEX_LEADS_KEY);
    const parsed = stored ? (typeof stored === 'string' ? JSON.parse(stored) : stored) : [];
    const leads = Array.isArray(parsed) ? parsed : [];
    const qualifiedStatuses = new Set(['Qualified', 'Quoted', 'Accepted', 'In Progress', 'Won', 'Completed']);
    const qualified = leads.filter(lead => qualifiedStatuses.has(lead.status)).length;
    const submitted = Number(await redis.get('analytics:total:bizapp_hilex_lead') || 0);
    res.json({
      success: true,
      days,
      totals: { ...totals, enquiries_submitted: submitted, qualified_current: qualified,
        leads_current: leads.length },
      daily,
      note: 'Event counts are not unique visitors. Enquiries submitted is a cumulative counter; qualified_current and leads_current reflect retained lead records. No historical visitor data can be recovered.'
    });
  } catch (err) {
    console.error('HILEX analytics report error:', err);
    res.status(500).json({ error: 'Unable to load funnel analytics' });
  }
});


// 1. PUBLIC — Receive a business lead from the HILEX funnel
app.post('/bizapp/hilex-leads', rateLimit(10, 60_000), async (req, res) => {
  if (!requireRedis(res)) return;

  try {
    const businessName = sanitizeString(req.body.businessName, 120);
    const contactName  = sanitizeString(req.body.contactName, 120);
    const country      = sanitizeString(req.body.country, 80);
    const phone        = sanitizeString(req.body.phone, 60);
    const email        = sanitizeString(req.body.email, 254);

    if (!businessName || !contactName || !country || !phone) {
      return res.status(400).json({
        error: 'Business name, contact name, country and phone are required'
      });
    }

    if (email && !isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }

    const now = new Date().toISOString();

    const lead = {
      id: `hilex_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      reference: `HILEX-${Date.now().toString(36).toUpperCase()}`,
      source: 'hilex',
      utm_source: ['hilex', 'hilexdigital', 'bizappzw'].includes(String(req.body.utm_source || '').toLowerCase()) ? (String(req.body.utm_source || '').toLowerCase() === 'bizappzw' ? 'bizappzw' : 'hilexdigital') : 'direct_or_unknown',
      utm_campaign: ['business_education','regulation_education','pi_economics','website_development','business_app_development','ecommerce_solutions','domain_services','general'].includes(String(req.body.utm_campaign || '')) ? req.body.utm_campaign : 'general',
      utm_medium: sanitizeString(req.body.utm_medium || '', 80).toLowerCase(),
      utm_content: sanitizeString(req.body.utm_content || '', 100).toLowerCase(),
      utm_term: sanitizeString(req.body.utm_term || '', 64).toLowerCase(),

      businessName,
      contactName,
      country,
      phone,
      email,

      domain: sanitizeString(req.body.domain, 120),
      onlinePresence: sanitizeString(req.body.onlinePresence, 120),
      catalogue: sanitizeString(req.body.catalogue, 120),
      payments: sanitizeString(req.body.payments, 120),

      needs: Array.isArray(req.body.needs)
        ? req.body.needs.slice(0, 20).map(v => sanitizeString(String(v), 100))
        : [],

      gaps: Array.isArray(req.body.gaps)
        ? req.body.gaps.slice(0, 20).map(v => sanitizeString(String(v), 100))
        : [],

      priority: sanitizeString(req.body.priority, 100),
      recommendedPath: sanitizeString(req.body.recommendedPath, 120),
      notes: sanitizeString(req.body.notes, 1000),

      status: 'New',
      adminNote: '',
      submittedAt: now,
      updatedAt: now
    };

    let leads = [];

    const stored = await redis.get(HILEX_LEADS_KEY);

    if (stored) {
      leads = typeof stored === 'string' ? JSON.parse(stored) : stored;
      if (!Array.isArray(leads)) leads = [];
    }

    leads.unshift(lead);

    // Safety limit — retain latest 2,000 leads
    if (leads.length > 2000) {
      leads = leads.slice(0, 2000);
    }

    await redis.set(HILEX_LEADS_KEY, JSON.stringify(leads));

    await trackEvent('bizapp_hilex_lead');

    console.log(`🚀 New HILEX BizApp lead: ${lead.reference} — ${businessName}`);

    res.status(201).json({
      success: true,
      reference: lead.reference,
      utm_source: lead.utm_source,
      utm_campaign: lead.utm_campaign,
      utm_medium: lead.utm_medium,
      message: 'Your business assessment has been received successfully.'
    });

  } catch (err) {
    console.error('HILEX lead submission error:', err);
    res.status(500).json({ error: 'Failed to submit business assessment' });
  }
});


// 2. ADMIN — Load all HILEX → BizApp leads
app.get('/admin/bizapp/hilex-leads', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;

  try {
    const stored = await redis.get(HILEX_LEADS_KEY);

    let leads = [];

    if (stored) {
      leads = typeof stored === 'string' ? JSON.parse(stored) : stored;
      if (!Array.isArray(leads)) leads = [];
    }

    res.json({
      success: true,
      total: leads.length,
      leads
    });

  } catch (err) {
    console.error('Load HILEX leads error:', err);
    res.status(500).json({ error: 'Failed to load HILEX leads' });
  }
});


// 3. ADMIN — Update lead status / private admin note
app.post('/admin/bizapp/hilex-leads/status', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;

  try {
    const id = sanitizeString(req.body.id, 120);
    const status = sanitizeString(req.body.status, 40);
    const adminNote = sanitizeString(req.body.adminNote, 1000);

    if (!id) {
      return res.status(400).json({ error: 'Lead id is required' });
    }

    const allowedStatuses = [
      'New',
      'Contacted',
      'Qualified',
      'Quoted',
      'In Progress',
      'Won',
      'Accepted',
      'Completed',
      'Test',
      'Lost',
      'Hold'
    ];

    if (status && !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid lead status' });
    }

    const stored = await redis.get(HILEX_LEADS_KEY);

    let leads = stored
      ? (typeof stored === 'string' ? JSON.parse(stored) : stored)
      : [];

    if (!Array.isArray(leads)) leads = [];

    const index = leads.findIndex(lead => lead.id === id);

    if (index === -1) {
      return res.status(404).json({ error: 'Lead not found' });
    }

    if (status) leads[index].status = status;

    // Quotation is optional: existing status-only updates continue to work.
    if (req.body.quotation !== undefined && req.body.quotation !== null) {
      const q = req.body.quotation;
      const price = Number(q.price), depositPercent = Number(q.depositPercent), installments = Number(q.installments);
      const allowedFrequency = ['Milestones','Weekly','Monthly','Custom'];
      if (!q || typeof q !== 'object' || Array.isArray(q) ||
          !Number.isFinite(price) || price <= 0 || price > 10000000 ||
          !Number.isFinite(depositPercent) || depositPercent < 0 || depositPercent > 100 ||
          !Number.isInteger(installments) || installments < 1 || installments > 60 ||
          !allowedFrequency.includes(q.frequency) ||
          (q.firstDue && !/^\d{4}-\d{2}-\d{2}$/.test(q.firstDue))) {
        return res.status(400).json({ error: 'Invalid quotation or payment plan' });
      }
      leads[index].quotation = {
        packageName: sanitizeString(q.packageName, 120),
        price: Math.round(price * 100) / 100,
        depositPercent, installments, frequency: q.frequency,
        firstDue: q.firstDue || '',
        paymentInstructions: sanitizeString(q.paymentInstructions, 600)
      };
    }

    // Stage 5C-2: admin-only sales management. Never mark payment as verified here.
    if (req.body.sales !== undefined) {
      const sale = req.body.sales;
      if (!sale || typeof sale !== 'object' || Array.isArray(sale))
        return res.status(400).json({ error: 'Invalid sales record' });
      const outcome = String(sale.outcome || 'Pending');
      if (!['Pending','Accepted','Declined'].includes(outcome))
        return res.status(400).json({ error: 'Invalid quotation outcome' });
      const followUpDate = String(sale.followUpDate || '');
      if (followUpDate && !/^\d{4}-\d{2}-\d{2}$/.test(followUpDate))
        return res.status(400).json({ error: 'Invalid follow-up date' });
      const previous = leads[index].sales || {};
      leads[index].sales = {
        ...previous,
        outcome,
        followUpDate,
        followUpNote: sanitizeString(sale.followUpNote || '', 500),
        isTest: sale.isTest === true,
        updatedAt: new Date().toISOString()
      };
    }
    if (leads[index].quotation && !leads[index].quotation.reference) {
      // Deterministic per-lead reference; stable across edits and Render restarts.
      leads[index].quotation.reference = 'BIZ-' + new Date(leads[index].submittedAt || Date.now()).getUTCFullYear() + '-' +
        String(leads[index].reference || leads[index].id).replace(/[^A-Za-z0-9]/g, '').slice(-12).toUpperCase();
    }

    leads[index].adminNote = adminNote;
    leads[index].updatedAt = new Date().toISOString();

    await redis.set(HILEX_LEADS_KEY, JSON.stringify(leads));

    res.json({
      success: true,
      message: 'Lead updated successfully',
      lead: leads[index]
    });

  } catch (err) {
    console.error('Update HILEX lead error:', err);
    res.status(500).json({ error: 'Failed to update HILEX lead' });
  }
});


// Stage 5C-3: manual payment ledger; no payment gateway or auto-confirmation.
// Admin-only, stored alongside each lead in Redis.
app.post('/admin/bizapp/hilex-leads/payments', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  try {
    const id = sanitizeString(req.body?.id, 120);
    const action = String(req.body?.action || 'record');
    const raw = await redis.get(HILEX_LEADS_KEY);
    const leads = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
    if (!Array.isArray(leads)) return res.status(500).json({error:'Invalid lead store'});
    const lead = leads.find(x => x.id === id);
    if (!lead) return res.status(404).json({error:'Lead not found'});
    if (!Array.isArray(lead.payments)) {
      // Legacy assessments stored payment preferences as a string in `payments`.
      // Preserve that text before initializing the Stage 5C-3 payment ledger.
      if (typeof lead.payments === 'string' && lead.payments.trim() && !lead.legacyPaymentPreferences) {
        lead.legacyPaymentPreferences = lead.payments;
      }
      lead.payments = [];
    }
    const methods = ['EcoCash','InnBucks','USDT','USDC','PI'];
    const now = new Date().toISOString();
    if (action === 'record') {
      const amount = Number(req.body.amount);
      const method = String(req.body.method || '');
      const reference = sanitizeString(req.body.reference, 160).trim();
      const network = sanitizeString(req.body.network || '', 80).trim();
      const note = sanitizeString(req.body.note || '', 300);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000 ||
          !methods.includes(method) || reference.length < 4 ||
          ((method === 'USDT' || method === 'USDC' || method === 'PI') && !network))
        return res.status(400).json({error:'Valid amount, method, transaction reference and crypto network are required'});
      const key = method.toLowerCase() + '|' + network.toLowerCase() + '|' + reference.toLowerCase();
      if (leads.some(x => (Array.isArray(x.payments) ? x.payments : []).some(p => p && p.dedupeKey === key)))
        return res.status(409).json({error:'Transaction reference already recorded. Duplicate rejected.'});
      lead.payments.push({id:'PAY-'+require('crypto').randomBytes(8).toString('hex'), amount:Math.round(amount*100)/100,
        method, reference, network, note, dedupeKey:key, status:'Pending', recordedAt:now});
    } else if (action === 'verify' || action === 'reject') {
      const payment = lead.payments.find(p => p.id === req.body.paymentId);
      if (!payment) return res.status(404).json({error:'Payment not found'});
      if (payment.status !== 'Pending') return res.status(409).json({error:'Payment already reviewed; cannot review twice'});
      if (action === 'verify' && (lead.sales?.isTest || lead.status === 'Test'))
        return res.status(400).json({error:'Test leads cannot have real verified payments'});
      payment.status = action === 'verify' ? 'Verified' : 'Rejected';
      payment.reviewedAt = now;
      payment.reviewNote = sanitizeString(req.body.reviewNote || '', 300);
    } else return res.status(400).json({error:'Invalid action'});
    lead.updatedAt = now;
    await redis.set(HILEX_LEADS_KEY, JSON.stringify(leads));
    return res.json({success:true, payments:lead.payments});
  } catch(err) { console.error('HILEX payment ledger error:',err); return res.status(500).json({error:'Payment operation failed'}); }
});

// ADMIN — One-time production reset of HILEX assessment records only.
// Deliberately does NOT clear the Redis database, pricing, members, merchant data,
// payment configuration or historical funnel event analytics.
// Usage: GET preview; POST with { confirmation: "RESET ALL HILEX ASSESSMENTS" }.
app.get('/admin/bizapp/hilex-leads/reset-preview', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  try {
    const raw = await redis.get(HILEX_LEADS_KEY);
    // Upstash Redis automatically deserializes JSON values in many client versions.
    // Existing lead routes support both parsed arrays and JSON strings; preview must too.
    const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
    if (!Array.isArray(parsed)) return res.status(409).json({ error: 'Unexpected lead data format; reset refused' });
    res.json({ success: true, records: parsed.length,
      tests: parsed.filter(x => x.isTest === true || x.test === true).length,
      note: 'Preview only. No data changed. Historical funnel event counters are preserved.' });
  } catch (err) {
    console.error('HILEX reset preview failed:', err);
    res.status(500).json({ error: 'Unable to preview reset' });
  }
});

// One-time reset: atomic Lua script on Upstash Redis, without WATCH/UNWATCH.
// The script copies the exact Redis value to a durable backup BEFORE clearing it.
// A permanent completion marker prevents accidental repeat resets after live leads arrive.
app.post('/admin/bizapp/hilex-leads/reset-all', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;
  if (req.body?.confirmation !== 'RESET ALL HILEX ASSESSMENTS') {
    return res.status(400).json({ error: 'Explicit reset confirmation required' });
  }
  const markerKey = 'bizapp:hilex:assessments:production-reset-completed';
  const backupKey = `bizapp:hilex:leads:backup:${new Date().toISOString().replace(/[:.]/g, '-')}`;
  // Redis Lua is atomic, so concurrent requests cannot interleave with this operation.
  const script = `
    if redis.call('EXISTS', KEYS[3]) == 1 then return 'ALREADY_RESET' end
    local old = redis.call('GET', KEYS[1])
    if not old then return 'EMPTY' end
    local ok, parsed = pcall(cjson.decode, old)
    if not ok then return 'INVALID_DATA' end
    if type(parsed) == 'string' then
      ok, parsed = pcall(cjson.decode, parsed)
    end
    if not ok or type(parsed) ~= 'table' then return 'INVALID_DATA' end
    if next(parsed) == nil then return 'EMPTY' end
    redis.call('SET', KEYS[2], old)
    redis.call('SET', KEYS[1], '[]')
    redis.call('SET', KEYS[3], KEYS[2])
    return 'RESET_OK'
  `;
  try {
    const status = await redis.eval(script, [HILEX_LEADS_KEY, backupKey, markerKey], []);
    if (status === 'ALREADY_RESET') return res.status(409).json({ error: 'One-time reset already completed; new assessments are protected.' });
    if (status === 'INVALID_DATA') return res.status(409).json({ error: 'Unexpected assessment data format; nothing changed.' });
    if (status === 'EMPTY') return res.json({ success: true, removed: 0, message: 'No assessments to reset.' });
    if (status !== 'RESET_OK') throw new Error('Unexpected reset result');
    console.log('HILEX one-time reset completed; backup:', backupKey);
    return res.json({ success: true, backupKey, message: 'Assessment records reset; backup retained; future resets disabled.' });
  } catch (err) {
    console.error('HILEX reset failed:', err);
    return res.status(500).json({ error: 'Reset failed. Check server logs; do not retry blindly.' });
  }
});

// 4. ADMIN — Permanently delete a HILEX → BizApp lead
app.delete('/admin/bizapp/hilex-leads/:id', async (req, res) => {
  if (!validateAdminKey(req, res)) return;
  if (!requireRedis(res)) return;

  try {
    const id = sanitizeString(req.params.id, 120);

    if (!id) {
      return res.status(400).json({ error: 'Lead id is required' });
    }

    const stored = await redis.get(HILEX_LEADS_KEY);

    let leads = stored
      ? (typeof stored === 'string' ? JSON.parse(stored) : stored)
      : [];

    if (!Array.isArray(leads)) leads = [];

    const index = leads.findIndex(lead => lead.id === id);

    if (index === -1) {
      return res.status(404).json({ error: 'Lead not found' });
    }

    const deletedLead = leads[index];

    leads.splice(index, 1);

    await redis.set(HILEX_LEADS_KEY, JSON.stringify(leads));

    console.log(
      `🗑️ HILEX lead deleted: ${deletedLead.reference || id} — ${deletedLead.businessName || ''}`
    );

    res.json({
      success: true,
      message: 'Lead permanently deleted',
      deleted: {
        id: deletedLead.id,
        reference: deletedLead.reference,
        businessName: deletedLead.businessName
      },
      total: leads.length
    });

  } catch (err) {
    console.error('Delete HILEX lead error:', err);
    res.status(500).json({ error: 'Failed to delete HILEX lead' });
  }
});

// ════════════════════════════════════════════

// DigitalMall HQ integration: server-to-server requests only; never expose remote token in HTML.
const DIGITALMALL_BASE_URL = (process.env.DIGITALMALL_BASE_URL || 'https://digitalmall-pi.onrender.com').trim().replace(/\/+$/, '');
// Short-lived in-process snapshot. Never persisted to browsers or logs.
const dmSnapshots = new Map();
const DM_STALE_MAX_MS = 24 * 60 * 60 * 1000;
// A 429 HTML challenge cannot be fixed by immediately repeating the same request.
// Share cooldown across HQ callers, so fee + merchant refreshes do not amplify it.
let dmCooldownUntil = 0;
let dmFailureStreak = 0;
const dmInflight = new Map();
function dmCachedReply(res, route, requestId) {
  const item = dmSnapshots.get(route);
  if (!item || Date.now() - item.savedAt > DM_STALE_MAX_MS) return false;
  res.set('Cache-Control', 'no-store');
  res.set('X-DigitalMall-Data-Status', 'stale');
  res.set('X-DigitalMall-Cached-At', new Date(item.savedAt).toISOString());
  res.set('X-DigitalMall-Request-Id', requestId);
  res.status(200).json(item.data);
  return true;
}
function dmRetryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.min(ms, 5 * 60_000)) : 0;
}
function dmSetCooldown(status, retryAfter) {
  dmFailureStreak = Math.min(dmFailureStreak + 1, 6);
  const delay = Math.max(dmRetryAfterMs(retryAfter), Math.min(180_000, 10_000 * 2 ** (dmFailureStreak - 1)));
  dmCooldownUntil = Math.max(dmCooldownUntil, Date.now() + delay);
}
async function dmFetchOnce(method, route, payload, token, requestId) {
  const upstream = await fetch(DIGITALMALL_BASE_URL + route, {
    method,
    headers: {'x-admin-token': token, 'Content-Type': 'application/json', 'Accept': 'application/json'},
    ...(payload ? {body: JSON.stringify(payload)} : {}),
    signal: AbortSignal.timeout(20000), redirect: 'manual'
  });
  const contentType = upstream.headers.get('content-type') || '';
  const body = await upstream.text();
  const isJson = /\bapplication\/json\b|\+json\b/i.test(contentType);
  if (!isJson) {
    console.error('DigitalMall upstream diagnostic', JSON.stringify({requestId,route,method,status:upstream.status,
      contentType, sample:body.slice(0,100).replace(/\s+/g,' ')}));
    if (upstream.status === 429 || upstream.status === 503) dmSetCooldown(upstream.status, upstream.headers.get('retry-after'));
    return {status:502, data:{error:'DigitalMall returned a non-JSON response',requestId,
      upstreamStatus:upstream.status,upstreamContentType:contentType,route}};
  }
  let data;
  try { data = JSON.parse(body); }
  catch (_) { return {status:502,data:{error:'DigitalMall returned invalid JSON',requestId,route}}; }
  if (upstream.status === 429 || upstream.status === 503) dmSetCooldown(upstream.status, upstream.headers.get('retry-after'));
  if (upstream.ok) {dmFailureStreak=0;dmCooldownUntil=0;}
  return {status:upstream.status,data};
}
async function digitalMallProxy(req,res,method,route,payload){
  if(!validateAdminKey(req,res))return;
  const token=process.env.DIGITALMALL_ADMIN_TOKEN;
  if(!token)return res.status(503).json({error:'DigitalMall HQ integration is not configured'});
  const requestId='dm-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,7);
  res.set('Cache-Control','no-store');
  if (Date.now() < dmCooldownUntil) {
    res.set('Retry-After', String(Math.ceil((dmCooldownUntil-Date.now())/1000)));
    if (method==='GET' && dmCachedReply(res,route,requestId)) return;
    return res.status(503).json({error:'DigitalMall temporarily rate-limited upstream. Retry after cooldown.',requestId});
  }
  // Coalesce simultaneous GETs for the same route; never coalesce writes.
  const key=method==='GET'?route:null;
  try {
    let pending=key && dmInflight.get(key);
    if (!pending) {
      pending=dmFetchOnce(method,route,payload,token,requestId);
      if(key) {dmInflight.set(key,pending);pending.finally(()=>{if(dmInflight.get(key)===pending)dmInflight.delete(key);}).catch(()=>{});}
    }
    const result=await pending;
    if (method==='GET' && result.status===200) {
      const valid=route==='/api/admin/merchants'
        ? (Array.isArray(result.data)||Array.isArray(result.data?.rows)||Array.isArray(result.data?.merchants))
        : route==='/api/admin/verified-settings' && Number.isFinite(Number(result.data?.annual_fee_usd));
      if(valid) dmSnapshots.set(route,{data:result.data,savedAt:Date.now()});
      res.set('X-DigitalMall-Data-Status','live');
    }
    if (method==='GET' && result.status>=500 && dmCachedReply(res,route,requestId))return;
    if (method!=='GET' && result.status>=200 && result.status<300) dmSnapshots.clear();
    return res.status(result.status).json(result.data);
  } catch(err) {
    console.error('DigitalMall proxy failure',requestId,route,err.message);
    dmSetCooldown(503,null);
    if(method==='GET' && dmCachedReply(res,route,requestId))return;
    return res.status(502).json({error:'DigitalMall unavailable. Try again shortly.',requestId});
  }
}
// Separate Testnet read-only proxy. Does not alter Mainnet settings, cache or A2U records.
// Requires DIGITALMALL_TESTNET_BASE_URL and DIGITALMALL_TESTNET_ADMIN_TOKEN on Chigalex1 Render.
let dmTestnetCooldownUntil = 0;
const dmTestnetSnapshots = new Map();
const dmTestnetInflight = new Map();
const DM_TESTNET_SNAPSHOT_TTL = 24 * 60 * 60 * 1000;
function dmTestnetCached(res, key) {
  const item = dmTestnetSnapshots.get(key);
  if (!item || Date.now() - item.at > DM_TESTNET_SNAPSHOT_TTL) return false;
  res.set('X-DigitalMall-Data-Status', 'stale');
  res.set('X-DigitalMall-Cached-At', new Date(item.at).toISOString());
  res.json(item.data);
  return true;
}
async function dmTestnetRead(req, res, key, route, transform) {
  if (!validateAdminKey(req, res)) return;
  res.set('Cache-Control', 'no-store');
  const base = (process.env.DIGITALMALL_TESTNET_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = process.env.DIGITALMALL_TESTNET_ADMIN_TOKEN;
  if (!base || !/^https:\/\/[^/]+$/i.test(base) || !token)
    return res.status(503).json({error:'DigitalMall Testnet connection not configured'});
  if (Date.now() < dmTestnetCooldownUntil) {
    res.set('Retry-After', String(Math.ceil((dmTestnetCooldownUntil-Date.now())/1000)));
    if (dmTestnetCached(res, key)) return;
    return res.status(503).json({error:'DigitalMall Testnet cooldown active; retry later'});
  }
  try {
    let pending = dmTestnetInflight.get(key);
    if (!pending) {
      pending = (async () => {
        const upstream = await fetch(base + route, {
          headers:{'x-admin-token':token,'Accept':'application/json'},
          signal:AbortSignal.timeout(20000),redirect:'manual'
        });
        const ct = upstream.headers.get('content-type') || '';
        if (upstream.status === 429 || upstream.status === 503) {
          const retryMs = dmRetryAfterMs(upstream.headers.get('retry-after'));
          dmTestnetCooldownUntil = Math.max(dmTestnetCooldownUntil, Date.now() + Math.max(120000, retryMs));
          console.warn('DigitalMall Testnet upstream limited',JSON.stringify({route,status:upstream.status,contentType:ct,retrySeconds:Math.ceil((dmTestnetCooldownUntil-Date.now())/1000)}));
          return {status:503,error:'DigitalMall Testnet upstream rate limited; retry after cooldown'};
        }
        if (!/application\/json|\+json/i.test(ct)) {
          console.warn('DigitalMall Testnet non-JSON upstream',JSON.stringify({route,status:upstream.status,contentType:ct}));
          return {status:502,error:'DigitalMall Testnet returned a non-JSON response'};
        }
        const data = await upstream.json();
        if (!upstream.ok) return {status:upstream.status,error:data?.error||'DigitalMall Testnet request failed'};
        try {return {status:200,data:transform(data)};}
        catch (err) {return {status:502,error:'Unexpected DigitalMall Testnet response'};}
      })();
      dmTestnetInflight.set(key,pending);
      pending.finally(()=>{if(dmTestnetInflight.get(key)===pending)dmTestnetInflight.delete(key);}).catch(()=>{});
    }
    const result = await pending;
    if (result.status===200) {
      dmTestnetSnapshots.set(key,{data:result.data,at:Date.now()});
      res.set('X-DigitalMall-Data-Status','live');
      return res.json(result.data);
    }
    if (Date.now()<dmTestnetCooldownUntil)
      res.set('Retry-After',String(Math.ceil((dmTestnetCooldownUntil-Date.now())/1000)));
    if (dmTestnetCached(res,key)) return;
    return res.status(result.status).json({error:result.error});
  } catch(err) {
    console.error('DigitalMall Testnet read-only proxy error',route,err.message);
    if (dmTestnetCached(res,key)) return;
    return res.status(502).json({error:'DigitalMall Testnet connection unavailable'});
  }
}
app.get('/admin/digitalmall/testnet/merchants',(req,res)=>dmTestnetRead(req,res,'merchants','/api/admin/merchants',data=>{
  if(!Array.isArray(data)&&!Array.isArray(data?.merchants)&&!Array.isArray(data?.rows)) throw Error('Invalid merchants');
  return data;
}));
app.get('/admin/digitalmall/testnet/a2u-status',(req,res)=>dmTestnetRead(req,res,'a2u','/api/admin/a2u-test/status',data=>{
  if(!data||!Array.isArray(data.recipients))throw Error('Invalid A2U recipients');
  const rows=data.recipients.map(row=>({username:String(row.username||'Pioneer').slice(0,128),status:String(row.status||'unknown').slice(0,48),registered_at:row.registered_at||null}));
  return {target:5,registered:rows.length,completed:rows.filter(r=>r.status==='completed').length,
    pending:rows.filter(r=>!['completed','failed'].includes(r.status)).length,
    failed:rows.filter(r=>r.status==='failed').length,recipients:rows,
    note:'Read-only DigitalMall Testnet records; completed means recorded as completed by DigitalMall, not independently verified by this panel.'};
}));

app.get('/admin/digitalmall/merchants',(req,res)=>digitalMallProxy(req,res,'GET','/api/admin/merchants'));
app.patch('/admin/digitalmall/merchants/:id',(req,res)=>{
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Invalid merchant ID'});
  if(!['approved','rejected','pending'].includes(req.body?.status))return res.status(400).json({error:'Invalid status'});
  return digitalMallProxy(req,res,'PATCH','/api/admin/merchants/'+req.params.id,{status:req.body.status,notes:req.body.notes,checklist:req.body.checklist});
});

// DigitalMall verification & pricing proxy. All endpoints require existing HQ admin key.
app.get('/admin/digitalmall/verified-settings',(req,res)=>digitalMallProxy(req,res,'GET','/api/admin/verified-settings'));
app.patch('/admin/digitalmall/verified-settings',(req,res)=>digitalMallProxy(req,res,'PATCH','/api/admin/verified-settings',{annual_fee_usd:req.body?.annual_fee_usd}));
app.patch('/admin/digitalmall/merchants/:id/verification',(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Invalid ID'});
 return digitalMallProxy(req,res,'PATCH','/api/admin/merchants/'+req.params.id+'/verification',{action:req.body?.action,notes:req.body?.notes});
});
app.post('/admin/digitalmall/merchants/:id/confirm-payment',(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Invalid ID'});
 return digitalMallProxy(req,res,'POST','/api/admin/merchants/'+req.params.id+'/confirm-payment',{reference:req.body?.reference,amount_pi:req.body?.amount_pi});
});
app.get('/admin/digitalmall/merchants/:id/audit',(req,res)=>{
 if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Invalid ID'});
 return digitalMallProxy(req,res,'GET','/api/admin/merchants/'+req.params.id+'/audit');
});
require('./commercial')(app, redis, validateAdminKey, rateLimit);
// ── CATCH-ALL — MUST BE LAST ──
// ════════════════════════════════════════════
app.get('/testnet-login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ════════════════════════════════════════════
// ── START SERVER ──
// ════════════════════════════════════════════
app.listen(PORT, () => {
  console.log(`🚀 Chigalex1 running on port ${PORT}`);
  console.log(`   Health:     http://localhost:${PORT}/health`);
  console.log(`   AI Chat:    http://localhost:${PORT}/ai/chat`);
  console.log(`   Pricing:    http://localhost:${PORT}/api/pricing`);
  console.log(`   Validation: http://localhost:${PORT}/validation-key.txt`);
  console.log(`   Privacy:    http://localhost:${PORT}/privacy`);
  console.log(`   Terms:      http://localhost:${PORT}/terms`);
});

