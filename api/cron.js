import { createHmac } from 'crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

function initFirebase() {
  if (getApps().length > 0) return;
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  initializeApp({ credential: cert(serviceAccount) });
}

function makeSign(partnerKey, baseStr) {
  return createHmac('sha256', partnerKey).update(baseStr).digest('hex');
}

// Refresh access token（成功後蝦皮會回傳新的 refresh token，必須存起來給下次用）
async function refreshAccessToken(partnerId, partnerKey, shopId, refreshToken) {
  const rt = String(refreshToken).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const baseStr = `${partnerId}/api/v2/auth/access_token/get${timestamp}`;
  const sign = makeSign(partnerKey, baseStr);
  const url = `https://partner.shopeemobile.com/api/v2/auth/access_token/get?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}`;
  const body = { partner_id: partnerId, shop_id: shopId, refresh_token: rt };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(`Refresh失敗: ${JSON.stringify(data)}`);
  return { accessToken: data.access_token, refreshToken: data.refresh_token || rt };
}

// 取得回覆率
async function getShopPerformance(partnerId, partnerKey, shopId, accessToken) {
  const at = String(accessToken).trim();
  const timestamp = Math.floor(Date.now() / 1000);
  const baseStr = `${partnerId}/api/v2/account_health/get_shop_performance${timestamp}${at}${shopId}`;
  const sign = makeSign(partnerKey, baseStr);
  const url = `https://partner.shopeemobile.com/api/v2/account_health/get_shop_performance?partner_id=${partnerId}&timestamp=${timestamp}&sign=${sign}&access_token=${encodeURIComponent(at)}&shop_id=${shopId}`;
  const res = await fetch(url);
  return await res.json();
}

// 台灣時間日期字串
function twDateStr(daysAgo = 0) {
  const tw = new Date(Date.now() + 8 * 3600000 - daysAgo * 86400000);
  return tw.toISOString().slice(0, 10);
}

export default async function handler(req, res) {
  const authHeader = req.headers['authorization'];
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    initFirebase();
    const db = getFirestore();
    const tokenDoc = db.collection('shopee_tokens').doc('accounts');

    const partnerId = parseInt(process.env.SHOPEE_PARTNER_ID);
    const partnerKey = process.env.SHOPEE_PARTNER_KEY;

    // ── 0. 帳號清單：資料庫（最新 token，含透過授權頁新增的帳號）＋環境變數（備援）──
    const envAccounts = JSON.parse(process.env.SHOPEE_ACCOUNTS || '[]');
    const envByAcct = {};
    for (const a of envAccounts) envByAcct[a.acct] = a;
    const storeSnap = await tokenDoc.get();
    const store = storeSnap.exists ? storeSnap.data() : {};
    const acctNames = [...new Set([...Object.keys(envByAcct), ...Object.keys(store)])].sort();

    // ── 1. 逐帳號 refresh：先試資料庫的最新 token，失敗再試環境變數的 token ──
    const freshTokens = {};
    const refreshErrors = [];
    const tokenSource = {};
    for (const acct of acctNames) {
      const fromStore = store[acct];
      const fromEnv = envByAcct[acct];
      const shopId = Number((fromStore && fromStore.shopId) || (fromEnv && fromEnv.shopId));
      const candidates = [];
      if (fromStore && fromStore.refreshToken) candidates.push(['資料庫', fromStore.refreshToken]);
      if (fromEnv && fromEnv.refreshToken && (!fromStore || fromEnv.refreshToken !== fromStore.refreshToken)) {
        candidates.push(['環境變數', fromEnv.refreshToken]);
      }
      let ok = false;
      const errs = [];
      for (const [src, rt] of candidates) {
        try {
          const fresh = await refreshAccessToken(partnerId, partnerKey, shopId, rt);
          freshTokens[acct] = { shopId, accessToken: fresh.accessToken, refreshToken: fresh.refreshToken };
          tokenSource[acct] = src;
          // 立刻存回，避免後面步驟出錯時新 token 遺失
          await tokenDoc.set({ [acct]: { ...freshTokens[acct], updatedAt: new Date().toISOString() } }, { merge: true });
          ok = true;
          break;
        } catch (e) {
          errs.push(`${src}: ${e.message}`);
        }
      }
      if (!ok) {
        refreshErrors.push(`帳號${acct} refresh失敗（需重新授權）: ${errs.join(' | ') || '沒有可用的 token'}`);
        // 最後手段：用舊 access token 試試，可能仍在 4 小時有效期內
        const oldAt = (fromStore && fromStore.accessToken) || (fromEnv && fromEnv.accessToken);
        if (oldAt) freshTokens[acct] = { shopId, accessToken: oldAt, refreshToken: '' };
      }
    }

    // ── 2. 呼叫蝦皮 API 取得回覆率 ──
    const results = {};
    const apiErrors = [];
    for (const [acctName, tok] of Object.entries(freshTokens)) {
      try {
        const data = await getShopPerformance(partnerId, partnerKey, tok.shopId, tok.accessToken);
        const metrics = data?.response?.shop_performance?.performance_metrics ||
                        data?.response?.metric_list || [];
        const chatMetric = metrics.find(m => m.metric_id === 11);
        if (chatMetric) {
          results[acctName] = parseFloat(parseFloat(chatMetric.current_period).toFixed(2));
        } else {
          apiErrors.push(`帳號${acctName}: 找不到回覆率 (${data?.error || data?.message || JSON.stringify(data).slice(0,100)})`);
        }
      } catch (e) {
        apiErrors.push(`帳號${acctName}: ${e.message}`);
      }
    }

    // ── 3. 寫入昨天的回覆率到 Firebase（早上8點跑，記錄前一天資料）──
    const today = twDateStr(1);
    const writeResults = [];

    if (Object.keys(results).length > 0) {
      const docRef = db.collection('daily4').doc(today);
      const existing = await docRef.get();
      const existingData = existing.exists ? existing.data() : { date: today };
      const newData = { ...existingData, date: today, _cronUpdated: new Date().toISOString() };
      for (const [acct, val] of Object.entries(results)) {
        newData[`rr${acct}`] = val;
      }
      await docRef.set(newData);
      writeResults.push(`${today}: ${JSON.stringify(results)}`);
    }

    return res.status(200).json({
      success: true,
      today,
      results,
      writeResults,
      tokenSource,
      refreshErrors: refreshErrors.length ? refreshErrors : undefined,
      apiErrors: apiErrors.length ? apiErrors : undefined,
    });

  } catch (e) {
    console.error('Cron error:', e);
    return res.status(500).json({ error: e.message });
  }
}
