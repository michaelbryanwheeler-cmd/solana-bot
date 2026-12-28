  require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Connection, Keypair, VersionedTransaction } = require('@solana/web3.js');

const app = express();
app.use(express.json({ limit: '64kb' }));

const PORT = Number(process.env.PORT) || 3000;
const HELIUS_RPC_URL = process.env.HELIUS_RPC_URL || 'https://api.mainnet-beta.solana.com';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const LIVE_SWAP_ENABLED = process.env.LIVE_SWAP_ENABLED === 'true';
const JUPITER_API_KEY = process.env.JUPITER_API_KEY || '';
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'data', 'bot-state.json');

const connection = new Connection(HELIUS_RPC_URL, 'confirmed');

const DEFAULT_STRATEGIES = [
  {
    id: 'Strat_A_20x',
    leverage: 20,
    initialStopPct: 0.20,
    trailActivationPct: 0.30,
    trailLockOffsetPct: 0.10,
    isPositionOpen: false,
    position: null,
    stats: { totalTrades: 0, wins: 0, totalPnlPct: 0 }
  },
  {
    id: 'Strat_B_30x',
    leverage: 30,
    initialStopPct: 0.30,
    trailActivationPct: 0.40,
    trailLockOffsetPct: 0.10,
    isPositionOpen: false,
    position: null,
    stats: { totalTrades: 0, wins: 0, totalPnlPct: 0 }
  }
];

let signalState = {
  consecutiveBuyCount: 0,
  consecutiveSellCount: 0
};

let activeStrategies = structuredClone(DEFAULT_STRATEGIES);

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw.signalState) {
      signalState = {
        consecutiveBuyCount: Number(raw.signalState.consecutiveBuyCount) || 0,
        consecutiveSellCount: Number(raw.signalState.consecutiveSellCount) || 0
      };
    }
    if (Array.isArray(raw.activeStrategies) && raw.activeStrategies.length > 0) {
      const defaultsById = new Map(DEFAULT_STRATEGIES.map((s) => [s.id, s]));
      activeStrategies = raw.activeStrategies.map((saved) => {
        const base = defaultsById.get(saved.id) || {};
        return {
          ...structuredClone(base),
          ...saved,
          stats: {
            totalTrades: 0,
            wins: 0,
            totalPnlPct: 0,
            ...(base.stats || {}),
            ...(saved.stats || {})
          }
        };
      });
    }
    console.log(`[State] Loaded persisted state from ${STATE_FILE}`);
  } catch (err) {
    console.error('[State] Failed to load state file, using defaults:', err.message);
  }
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify({ signalState, activeStrategies, updatedAt: new Date().toISOString() }, null, 2)
    );
    fs.renameSync(tmpFile, STATE_FILE);
  } catch (err) {
    console.error('[State] Failed to persist state:', err.message);
  }
}

function timingSafeEquals(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireWebhookAuth(req, res, next) {
  if (!WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'WEBHOOK_SECRET is not configured on server' });
  }
  const headerSecret = req.get('x-webhook-secret') || '';
  const bodySecret = req.body && typeof req.body.secret === 'string' ? req.body.secret : '';
  if (!timingSafeEquals(headerSecret, WEBHOOK_SECRET) && !timingSafeEquals(bodySecret, WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized webhook request' });
  }
  next();
}

function parsePositivePrice(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function loadBurnerKeypair() {
  const raw = process.env.BURNER_PRIVATE_KEY_JSON;
  if (!raw) throw new Error('Missing BURNER_PRIVATE_KEY_JSON env var');
  const secretArray = JSON.parse(raw);
  return Keypair.fromSecretKey(Uint8Array.from(secretArray));
}

// Optional Jupiter Swap API v2 execution helper (spot swaps only; disabled unless LIVE_SWAP_ENABLED=true)
async function executeJupiterSwapV2({ inputMint, outputMint, amountRaw }) {
  if (!LIVE_SWAP_ENABLED) {
    return { simulated: true };
  }
  const keypair = loadBurnerKeypair();
  const headers = JUPITER_API_KEY ? { 'x-api-key': JUPITER_API_KEY } : {};

  const orderUrl = new URL('https://api.jup.ag/swap/v2/order');
  orderUrl.searchParams.set('inputMint', inputMint);
  orderUrl.searchParams.set('outputMint', outputMint);
  orderUrl.searchParams.set('amount', String(amountRaw));
  orderUrl.searchParams.set('taker', keypair.publicKey.toBase58());

  const orderRes = await fetch(orderUrl, { headers });
  if (!orderRes.ok) {
    throw new Error(`Jupiter /order failed (${orderRes.status}): ${await orderRes.text()}`);
  }
  const order = await orderRes.json();
  if (!order.transaction) {
    const details = order.errorCode || order.errorMessage || order.error || JSON.stringify(order);
    throw new Error(`Jupiter /order returned no transaction payload (${details})`);
  }
  if (!order.requestId) {
    throw new Error('Jupiter /order returned no requestId');
  }

  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
  tx.sign([keypair]);

  const execRes = await fetch('https://api.jup.ag/swap/v2/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      signedTransaction: Buffer.from(tx.serialize()).toString('base64'),
      requestId: order.requestId
    })
  });
  if (!execRes.ok) {
    throw new Error(`Jupiter /execute failed (${execRes.status}): ${await execRes.text()}`);
  }
  return execRes.json();
}

async function openStrategyPosition(strat, direction, currentPrice) {
  strat.isPositionOpen = true;

  const stopDistanceRatio = strat.initialStopPct / strat.leverage;
  const initialStopLoss =
    direction === 'LONG'
      ? currentPrice * (1 - stopDistanceRatio)
      : currentPrice * (1 + stopDistanceRatio);

  strat.position = {
    type: direction,
    entryPrice: currentPrice,
    highestPriceSeen: currentPrice,
    lowestPriceSeen: currentPrice,
    currentStopLoss: initialStopLoss,
    openedAt: new Date().toISOString()
  };

  console.log(
    `[${strat.id}] Opened ${direction} | Entry: $${currentPrice} | Leverage: ${strat.leverage}x | Stop: $${initialStopLoss.toFixed(4)} | LiveSwap: ${LIVE_SWAP_ENABLED}`
  );

  if (LIVE_SWAP_ENABLED && process.env.INPUT_MINT && process.env.OUTPUT_MINT && process.env.SWAP_AMOUNT_RAW) {
    if (direction === 'SHORT') {
      console.warn(
        `[${strat.id}] Skipping live Jupiter swap for SHORT: spot swaps do not open leveraged short positions.`
      );
      return;
    }
    try {
      const result = await executeJupiterSwapV2({
        inputMint: process.env.INPUT_MINT,
        outputMint
