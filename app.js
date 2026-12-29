// Shared by the Apps Script authority and both clients. No IO or default prices.
function normalizeGroupShippingPolicy(value) {
  if (value === null || value === undefined) return null;
  const money = n => n === null || (Number.isSafeInteger(n) && n >= 0 && n <= 1000000);
  if (!value || !Number.isInteger(value.boxes) || value.boxes < 1 || value.boxes > 100 ||
      !Array.isArray(value.fees) || value.fees.length !== value.boxes - 1 || !value.fees.every(money)) throw Error('GROUP_SHIPPING_INVALID');
  let offshore = null;
  if (value.offshore != null) {
    if (!money(value.offshore.full) || !Array.isArray(value.offshore.fees) ||
        value.offshore.fees.length !== value.boxes - 1 || !value.offshore.fees.every(money)) throw Error('GROUP_SHIPPING_INVALID');
    offshore = {full:value.offshore.full,fees:value.offshore.fees.slice()};
  }
  return {boxes:value.boxes,fees:value.fees.slice(),offshore};
}
function isGroupShippingReady(policy) {
  return !!policy && policy.fees.every(n => Number.isSafeInteger(n) && n >= 0);
}
function parseGroupShippingRule(rule) {
  if (typeof rule !== 'string' || !rule.startsWith('group_v1:')) return null;
  try {
    const data = JSON.parse(decodeURIComponent(rule.slice(9)));
    if (typeof data.name !== 'string' || !data.name.trim() || !Number.isInteger(data.revision) || data.revision < 1) throw Error();
    return {name:data.name,revision:data.revision,shipping:normalizeGroupShippingPolicy(data.shipping)};
  } catch (_) { throw Error('GROUP_SHIPPING_INVALID'); }
}
function encodeGroupShippingRule(config) {
  return 'group_v1:' + encodeURIComponent(JSON.stringify({name:config.name,revision:config.revision,shipping:config.shipping}));
}
function calculateGroupShipping(items, offshore, legacyCalculate) {
  const selected = items.filter(item => item.qty > 0);
  const groups = selected.map(item => parseGroupShippingRule(item.shippingRule));
  const first = groups.find(Boolean);
  if (!first) return legacyCalculate(selected.reduce((sum,item) => sum + item.qty * shippingRuleUnits(item.shippingRule),0));
  if (groups.some(group => !group || group.name !== first.name)) throw Error('SHIPPING_GROUP_MIX_NOT_SUPPORTED');
  if (selected.some(item => !Number.isSafeInteger(item.qty) || item.qty < 1) ||
      groups.some(group => JSON.stringify(group) !== JSON.stringify(first))) throw Error('GROUP_SHIPPING_REFRESH_REQUIRED');
  const p = first.shipping;
  if (!isGroupShippingReady(p)) throw Error('GROUP_SHIPPING_NOT_CONFIGURED');
  const quantity = selected.reduce((sum,item) => sum + item.qty,0);
  if (!Number.isSafeInteger(quantity)) throw Error('GROUP_SHIPPING_INVALID');
  const full = Math.floor(quantity / p.boxes), remainder = quantity % p.boxes;
  if (offshore) {
    if (!p.offshore || p.offshore.full === null || p.offshore.fees.some(n => n === null)) throw Error('GROUP_OFFSHORE_NOT_CONFIGURED');
    const fee=full * p.offshore.full + (remainder ? p.offshore.fees[remainder - 1] : 0);
    if(!Number.isSafeInteger(fee))throw Error("GROUP_SHIPPING_INVALID");
    return fee;
  }
  return remainder ? p.fees[remainder - 1] : 0;
}

var groupShippingCalculationError = '';
function groupShippingMessage(code) {
 return ({SHIPPING_GROUP_MIX_NOT_SUPPORTED:'目前選到不同群組的商品，請保留同一群組後再結帳。',GROUP_OFFSHORE_NOT_CONFIGURED:'此商品尚未設定離島運費，請聯絡農園確認。',GROUP_SHIPPING_NOT_CONFIGURED:'此商品運費尚未設定完成，請聯絡農園確認。',GROUP_SHIPPING_REFRESH_REQUIRED:'運費規則已更新，請重新整理商品後再結帳。'})[code] || '目前無法確認運費，請重新整理商品後再試。';
}
function publicGroupShippingLabel(product) {
 const group=parseGroupShippingRule(getPublicProductShippingRule(product));
 return group ? (isGroupShippingReady(group.shipping) ? `每 ${group.shipping.boxes} 盒一組免運，剩餘盒數另計` : '運費尚未設定') : ({full_1:'一箱免運',half_6:'六盒免運',standard_3:'三盒免運'})[getPublicProductShippingRule(product)];
}
let citySelector;
let orderHistoryList = [];
let isSyncing = false;
let currentUserId = ""; // 全域儲存 LINE UID
let currentUserDisplayName = ""; // 全域儲存 LINE 顯示名稱
let lineIdentityPromise = null;
let lineLiffInitializationPromise = null;
let myOrdersList = [];
let myOrdersLoaded = false;
let focusedMyOrderNo = "";
let shippingBatchesReady = false;
let lineFriendshipState = "checking";
let lineFriendshipCheckPromise = null;
let lineOfficialAccountFriendUrl = "";
let lineLoginRedirectInProgress = false;
let orderSubmitInProgress = false;
let activeOrderSubmission = null;
let pendingLineFriendOrder = null;
let lineFriendActionInProgress = false;
let lineLiffInitialized = false;
let desktopPairingToken = "";
let linePairingPollTimer = null;
let linePairingPollStartedAt = 0;
let linePairingPollInFlight = false;
let linePairingPollFailureCount = 0;
let linePairingCompletionPromise = null;
let orderFunnelSessionId = "";
let orderFunnelProductSelected = false;
let orderDraftSaveTimer = null;
let orderDraftRestoring = false;
let cachedOrderDraft = null;
const ORDER_SYSTEM_CONFIG = window.ORDER_SYSTEM_CONFIG;
if (!ORDER_SYSTEM_CONFIG) {
  throw new Error("ORDER_SYSTEM_CONFIG_MISSING");
}
const LINE_LIFF_ID = String(ORDER_SYSTEM_CONFIG.line?.liffId || "");
const LINE_LIFF_URL = `https://liff.line.me/${LINE_LIFF_ID}`;
let orderFormSupplementState = {
  successVisible: false,
  historyVisible: false,
};
const GAS_ORDERS_API_URL = String(ORDER_SYSTEM_CONFIG.gasApiUrl || "");
const STORAGE_NAMESPACE = `${ORDER_SYSTEM_CONFIG.productId}:${ORDER_SYSTEM_CONFIG.customerId}:${ORDER_SYSTEM_CONFIG.environment}`;
const ORDER_FUNNEL_SESSION_STORAGE_KEY = `${STORAGE_NAMESPACE}:orderFunnelSessionId`;
const LIFF_INVALID_GRANT_RECOVERY_KEY = `${STORAGE_NAMESPACE}:liffInvalidGrantRecovered`;
const ORDER_DRAFT_STORAGE_KEY = `${STORAGE_NAMESPACE}:orderDraftV1`;
const PUBLIC_ORDER_REQUEST_STORAGE_KEY = `${STORAGE_NAMESPACE}:publicOrderRequestV1`;
const ORDER_DRAFT_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const LINE_PAIRING_POLL_INTERVAL_MS = 2500;
const LINE_PAIRING_POLL_MAX_DURATION_MS = 10 * 60 * 1000;
const LINE_PAIRING_POLL_REQUEST_TIMEOUT_MS = 12000;
const LINE_PAIRING_POLL_MAX_BACKOFF_MS = 30000;
const LOW_STOCK_DISPLAY_THRESHOLD = 50;
const OFFSHORE_SHIPPING_KEYWORDS = ["金門", "澎湖", "連江", "馬祖", "綠島", "蘭嶼鄉", "琉球鄉"];
const PUBLIC_PRODUCT_CATALOG_FALLBACK = [
  {
    id: "p10A",
    code: "10A",
    variety: "牛奶梨",
    category: "一般禮盒",
    grade: "10 A",
    weight: "9.1~10兩",
    count: "12顆",
    price: 700,
    active: false,
    sortOrder: 1,
  },
  {
    id: "p11A",
    code: "11A",
    variety: "牛奶梨",
    category: "一般禮盒",
    grade: "11 A",
    weight: "10.1~11兩",
    count: "10顆",
    price: 700,
    active: false,
    sortOrder: 2,
  },
  {
    id: "p12A",
    code: "12A",
    variety: "牛奶梨",
    category: "一般禮盒",
    grade: "12 A",
    weight: "11.1~12兩",
    count: "10顆",
    price: 800,
    active: false,
    sortOrder: 3,
  },
  {
    id: "p13A",
    code: "13A",
    variety: "牛奶梨",
    category: "一般禮盒",
    grade: "13 A",
    weight: "12.1~13兩",
    count: "10顆",
    price: 900,
    stock: 8,
    active: true,
    sortOrder: 4,
  },
  {
    id: "p14A",
    code: "14A",
    variety: "牛奶梨",
    category: "一般禮盒",
    grade: "14 A",
    weight: "13.1~14兩",
    count: "10顆",
    price: 1000,
    active: true,
    sortOrder: 5,
  },
  {
    id: "p15A",
    code: "15A",
    variety: "牛奶梨",
    category: "一般禮盒",
    grade: "15 A",
    weight: "14.1~15兩",
    count: "10顆",
    price: 1100,
    active: true,
    sortOrder: 6,
  },
  {
    id: "p17A",
    code: "17A",
    variety: "蔗香梨",
    category: "一般禮盒",
    grade: "17 A",
    weight: "15.1~17兩",
    count: "8顆",
    price: 1200,
    stock: 12,
    active: true,
    sortOrder: 7,
  },
  {
    id: "p19A",
    code: "19A",
    variety: "蔗香梨",
    category: "一般禮盒",
    grade: "19 A",
    weight: "17.1~19兩",
    count: "8顆",
    price: 1300,
    active: true,
    sortOrder: 8,
  },
  {
    id: "p21A",
    code: "21A",
    variety: "蔗香梨",
    category: "一般禮盒",
    grade: "21 A",
    weight: "19.1~21兩",
    count: "6顆",
    price: 1200,
    active: true,
    sortOrder: 9,
  },
  {
    id: "p25A",
    code: "25A",
    variety: "蔗香梨",
    category: "一般禮盒",
    grade: "25 A",
    weight: "23.1~25兩",
    count: "6顆",
    price: 1500,
    active: false,
    sortOrder: 10,
  },
  {
    id: "p27A",
    code: "27A",
    variety: "蔗香梨",
    category: "一般禮盒",
    grade: "27 A",
    weight: "25.1~26兩",
    count: "5顆",
    price: 1500,
    active: false,
    sortOrder: 11,
  },
  {
    id: "p30A",
    code: "30A",
    variety: "蔗香梨",
    category: "兩粒禮盒",
    grade: "30 A",
    weight: "28.1~30兩",
    count: "2顆",
    price: 600,
    active: true,
    sortOrder: 12,
  },
  {
    id: "p32A",
    code: "32A",
    variety: "蔗香梨",
    category: "兩粒禮盒",
    grade: "32 A",
    weight: "30.1~32兩",
    count: "2顆",
    price: 700,
    stock: 4,
    active: true,
    sortOrder: 13,
  },
  {
    id: "p34A",
    code: "34A",
    variety: "蔗香梨",
    category: "兩粒禮盒",
    grade: "34 A",
    weight: "32.1兩以上",
    count: "2顆",
    price: 800,
    active: true,
    sortOrder: 14,
  },
];
let PUBLIC_PRODUCT_CATALOG = [];
let publicProductCatalogState = "loading";
const publicPackagingSelection = new Map();

function getOrderFunnelSessionId() {
  if (orderFunnelSessionId) return orderFunnelSessionId;
  try {
    orderFunnelSessionId = sessionStorage.getItem(
      ORDER_FUNNEL_SESSION_STORAGE_KEY,
    );
  } catch (error) {
    console.warn("無法讀取訂購漏斗工作階段：", error);
  }
  if (!orderFunnelSessionId) {
    orderFunnelSessionId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `session-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    try {
      sessionStorage.setItem(
        ORDER_FUNNEL_SESSION_STORAGE_KEY,
        orderFunnelSessionId,
      );
    } catch (error) {
      console.warn("無法儲存訂購漏斗工作階段：", error);
    }
  }
  return orderFunnelSessionId;
}

function getOrderFunnelSource() {
  return String(getInitialCustomerViewParams().get("src") || "direct").trim();
}

function getOrderFunnelContextType() {
  try {
    return String(liff.getContext?.()?.type || "unknown");
  } catch (error) {
    return "unknown";
  }
}

function createGasRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function addGasGetTraceContext(requestUrl, requestSource) {
  requestUrl.searchParams.set("source", String(requestSource || "customer_page"));
  requestUrl.searchParams.set("requestId", createGasRequestId());
  return requestUrl;
}

async function fetchGasJsonGetWithRetry(requestUrl, maxAttempts = 3) {
  let lastError = null;
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const attemptUrl = new URL(requestUrl.toString());
      attemptUrl.searchParams.set("t", String(Date.now()));
      attemptUrl.searchParams.set("requestId", createGasRequestId());
      const response = await fetch(attemptUrl.toString(), {
        method: "GET",
        cache: "no-store",
      });
      const responseText = await response.text();
      if (!response.ok) {
        throw new Error(`GAS_HTTP_${response.status}`);
      }
      try {
        return { response, payload: JSON.parse(responseText) };
      } catch (parseError) {
        throw new Error("GAS_NON_JSON_RESPONSE");
      }
    } catch (error) {
      lastError = error;
      if (attempt >= attempts) break;
      await new Promise((resolve) =>
        window.setTimeout(resolve, 500 * attempt),
      );
    }
  }
  throw lastError || new Error("GAS_GET_FAILED");
}

function recordOrderFunnelEvent(eventName, details = {}) {
  const payload = {
    action: "logOrderFunnelEvent",
    sessionId: getOrderFunnelSessionId(),
    eventName: String(eventName || "").trim(),
    source: getOrderFunnelSource(),
    view: String(getInitialCustomerViewParams().get("view") || "form"),
    pagePath: window.location.pathname,
    contextType: getOrderFunnelContextType(),
    inLineClient:
      typeof liff !== "undefined" &&
      typeof liff.isInClient === "function" &&
      liff.isInClient(),
    mobile: isMobileDeviceBrowser(),
    detail: String(details.detail || "").trim(),
    errorCode: String(details.errorCode || "").trim(),
    clientTime: new Date().toISOString(),
  };

  fetch(GAS_ORDERS_API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch((error) => {
    console.warn("訂購漏斗事件寫入失敗：", error);
  });
}

function saveLineIdentity(userId, displayName = "") {
  const normalizedUserId = String(userId || "").trim();
  if (normalizedUserId) currentUserId = normalizedUserId;

  const normalizedDisplayName = String(displayName || "").trim();
  if (normalizedDisplayName) currentUserDisplayName = normalizedDisplayName;

  const uidInput = document.getElementById("lineUserIdInput");
  if (uidInput && currentUserId) uidInput.value = currentUserId;
}

async function initializeLiffSdk() {
  if (lineLiffInitialized) return;
  if (lineLiffInitializationPromise) return lineLiffInitializationPromise;
  if (typeof liff === "undefined") throw new Error("LIFF_SDK_UNAVAILABLE");

  const initializationPromise = (async () => {
    try {
      await liff.init({ liffId: LINE_LIFF_ID });
      lineLiffInitialized = true;
      try {
        sessionStorage.removeItem(LIFF_INVALID_GRANT_RECOVERY_KEY);
      } catch (storageError) {
        console.warn("無法清除 LIFF 恢復旗標：", storageError);
      }
    } catch (error) {
      if (recoverFromLiffInvalidGrant(error)) {
        // 等待頁面跳回乾淨的 LIFF URL，避免舊頁繼續呼叫尚未初始化的 SDK。
        await new Promise(() => {});
      }
      throw error;
    }
  })();

  lineLiffInitializationPromise = initializationPromise;
  try {
    await initializationPromise;
  } finally {
    if (lineLiffInitializationPromise === initializationPromise) {
      lineLiffInitializationPromise = null;
    }
  }
}

function recoverFromLiffInvalidGrant(error) {
  const errorText = `${error?.code || ""} ${error?.message || error || ""}`
    .toLowerCase()
    .trim();
  if (!errorText.includes("invalid_grant")) return false;

  try {
    if (sessionStorage.getItem(LIFF_INVALID_GRANT_RECOVERY_KEY) === "1") {
      return false;
    }
    sessionStorage.setItem(LIFF_INVALID_GRANT_RECOVERY_KEY, "1");
  } catch (storageError) {
    console.warn("無法設定 LIFF 恢復旗標：", storageError);
  }

  const currentParams = getInitialCustomerViewParams();
  const recoveryUrl = new URL(LINE_LIFF_URL);
  ["view", "order", "src", "pair"].forEach((key) => {
    const value = String(currentParams.get(key) || "").trim();
    if (value) recoveryUrl.searchParams.set(key, value);
  });
  lineLoginRedirectInProgress = true;
  recordOrderFunnelEvent("liff_error", {
    errorCode: "invalid_grant_recovering",
  });
  window.location.replace(recoveryUrl.toString());
  return true;
}

async function initializeLineIdentity() {
  if (currentUserId) return currentUserId;
  if (lineIdentityPromise) return lineIdentityPromise;

  lineIdentityPromise = (async () => {
    await initializeLiffSdk();
    console.log("LIFF 初始化成功！");

    if (!liff.isLoggedIn()) {
      lineLoginRedirectInProgress = true;
      const redirectUrl = new URL(window.location.href);
      ["code", "state", "friendship_status_changed"].forEach((key) =>
        redirectUrl.searchParams.delete(key),
      );
      liff.login({ redirectUri: redirectUrl.toString() });
      return "";
    }

    lineLoginRedirectInProgress = false;

    // ID token 內的 sub 就是 LINE UID，不必等 getProfile 請求才能送單。
    if (typeof liff.getDecodedIDToken === "function") {
      const decodedToken = liff.getDecodedIDToken();
      saveLineIdentity(decodedToken?.sub, decodedToken?.name);
    }

    // 顯示名稱與 UID 備援；失敗時仍可以用 token 由後端驗證。
    if (typeof liff.getProfile === "function") {
      liff
        .getProfile()
        .then((profile) => {
          saveLineIdentity(profile?.userId, profile?.displayName);
        })
        .catch((error) => {
          console.warn("撈取 LINE Profile 失敗，改用 LIFF token 驗證：", error);
        });
    }

    return currentUserId;
  })();

  try {
    return await lineIdentityPromise;
  } finally {
    lineIdentityPromise = null;
  }
}

function updateOrderSubmitAvailability() {
  const button =
    document.getElementById("submitBtn") ||
    document.querySelector(".submit-btn");
  if (!button) return;
  button.disabled =
    !!groupShippingCalculationError ||
    orderSubmitInProgress ||
    !!activeOrderSubmission ||
    !!pendingLineFriendOrder ||
    lineFriendActionInProgress ||
    publicProductCatalogState !== "ready" ||
    !isTwoPieceSelectionComplete() ||
    !shippingBatchesReady;
}

async function fetchLineOfficialAccountFriendUrl() {
  if (lineOfficialAccountFriendUrl) return lineOfficialAccountFriendUrl;
  const requestUrl = new URL(GAS_ORDERS_API_URL);
  requestUrl.searchParams.set("action", "readLineOfficialAccountInfo");
  requestUrl.searchParams.set("t", String(Date.now()));
  addGasGetTraceContext(requestUrl, "customer_line_friend_info");
  const response = await fetch(requestUrl.toString(), {
    method: "GET",
    cache: "no-store",
  });
  const payload = await response.json();
  if (
    !response.ok ||
    payload?.ok !== true ||
    payload?.action !== "readLineOfficialAccountInfo" ||
    !String(payload?.friendUrl || "").trim()
  ) {
    throw new Error("LINE_OFFICIAL_ACCOUNT_INFO_UNAVAILABLE");
  }
  lineOfficialAccountFriendUrl = String(payload.friendUrl).trim();
  return lineOfficialAccountFriendUrl;
}

async function checkLineOfficialAccountFriendshipThroughBackend() {
  const idToken =
    typeof liff !== "undefined" && typeof liff.getIDToken === "function"
      ? liff.getIDToken() || ""
      : "";
  const accessToken =
    typeof liff !== "undefined" && typeof liff.getAccessToken === "function"
      ? liff.getAccessToken() || ""
      : "";
  if (!idToken && !accessToken) {
    throw new Error("LINE_FRIENDSHIP_CHECK_UNAVAILABLE");
  }
  const response = await fetch(GAS_ORDERS_API_URL + "?t=" + Date.now(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      action: "checkLineOfficialAccountFriendship",
      idToken,
      accessToken,
    }),
  });
  const payload = await response.json();
  if (
    !response.ok ||
    payload?.ok !== true ||
    payload?.action !== "checkLineOfficialAccountFriendship"
  ) {
    throw new Error("LINE_FRIENDSHIP_CHECK_UNAVAILABLE");
  }
  return payload.friend === true;
}

function showLineFriendGate(message, options = {}) {
  const gate = document.getElementById("lineFriendGate");
  const messageElement = document.getElementById("lineFriendGateMessage");
  const addFriendLink = document.getElementById("lineAddFriendLink");
  const recheckButton = document.getElementById("lineFriendRecheck");
  if (recheckButton) recheckButton.hidden = options.allowRecheck !== true;
  if (messageElement && message) messageElement.textContent = message;
  if (addFriendLink) {
    addFriendLink.hidden = false;
  }
  const hint = document.getElementById("lineFriendGateHint");
  const cancel = document.getElementById("lineFriendCancel");
  if (hint) {
    hint.textContent = pendingLineFriendOrder
      ? "商品與填寫資料已保留，好友確認完成後會接續送出訂單。"
      : "好友確認完成後，即可繼續訂購。";
  }
  if (cancel) cancel.hidden = !pendingLineFriendOrder;
  if (gate) gate.hidden = false;
  document.body.classList.add("line-friend-gate-open");
  updateOrderSubmitAvailability();
}

function hideLineFriendGate() {
  const gate = document.getElementById("lineFriendGate");
  if (gate) gate.hidden = true;
  document.body.classList.remove("line-friend-gate-open");
  updateOrderSubmitAvailability();
}

async function checkLineOfficialAccountFriendship(options = {}) {
  if (lineFriendshipCheckPromise) return lineFriendshipCheckPromise;
  const showGate = options.showGate !== false;
  const checkPromise = (async () => {
    lineFriendshipState = "checking";
    updateOrderSubmitAvailability();
    try {
      if (typeof liff === "undefined" || !liff.isLoggedIn()) {
        throw new Error("LINE_FRIENDSHIP_CHECK_UNAVAILABLE");
      }
      let isFriend = false;
      if (typeof liff.getFriendship === "function") {
        try {
          const friendship = await liff.getFriendship();
          isFriend = friendship?.friendFlag === true;
        } catch (liffFriendshipError) {
          console.warn(
            "LIFF 好友檢查不可用，改由後端確認:",
            liffFriendshipError,
          );
          isFriend = await checkLineOfficialAccountFriendshipThroughBackend();
        }
      } else {
        isFriend = await checkLineOfficialAccountFriendshipThroughBackend();
      }
      if (isFriend) {
        lineFriendshipState = "friend";
        hideLineFriendGate();
        return true;
      }

      lineFriendshipState = "not_friend";
      if (showGate) {
        showLineFriendGate(
          `為了接收訂單成立與匯款資訊，請先加入${ORDER_SYSTEM_CONFIG.brandName}官方 LINE。`,
        );
      }
      return false;
    } catch (error) {
      console.error("LINE 好友狀態確認失敗:", error);
      lineFriendshipState = "error";
      if (showGate) {
        showLineFriendGate(
          "目前無法確認官方 LINE 好友狀態，請稍後按「重新確認好友狀態」。",
          { allowRecheck: true },
        );
      }
      return false;
    } finally {
      updateOrderSubmitAvailability();
    }
  })();
  lineFriendshipCheckPromise = checkPromise;
  try {
    return await checkPromise;
  } finally {
    if (lineFriendshipCheckPromise === checkPromise) {
      lineFriendshipCheckPromise = null;
    }
  }
}

function cancelPendingLineFriendOrder() {
  if (!pendingLineFriendOrder) return;
  pendingLineFriendOrder.cancelled = true;
  pendingLineFriendOrder = null;
  saveOrderDraft();
  hideLineFriendGate();
  document.getElementById("submitBtn")?.focus();
}

async function confirmLineOfficialAccountFriendship(openInvitation) {
  // Adding and rechecking share one lock; neither can submit a second order.
  if (lineFriendActionInProgress || activeOrderSubmission || orderSubmitInProgress) return;
  const pendingOrder = pendingLineFriendOrder;
  let resumeOrder = false;
  const isCancelled = () => pendingOrder &&
    (pendingOrder.cancelled || pendingLineFriendOrder !== pendingOrder);
  lineFriendActionInProgress = true;
  const buttons = ["lineAddFriendLink", "lineFriendRecheck"]
    .map((id) => document.getElementById(id)).filter(Boolean);
  buttons.forEach((button) => { button.disabled = true; });
  updateOrderSubmitAvailability();
  const message = document.getElementById("lineFriendGateMessage");
  if (message) message.textContent = openInvitation
    ? "正在開啟 LINE 好友確認視窗…"
    : "正在確認官方 LINE 好友狀態…";

  try {
    if (pendingOrder) saveOrderDraft();
    await initializeLineIdentity();
    if (lineLoginRedirectInProgress || isCancelled()) return;
    if (openInvitation) {
      if (typeof liff.requestFriendship !== "function") {
        throw new Error("LINE_REQUEST_FRIENDSHIP_UNAVAILABLE");
      }
      await liff.requestFriendship();
      if (isCancelled()) return;
    }
    // The native window closing does not prove the account is a friend.
    const isFriend = await checkLineOfficialAccountFriendship({ showGate: false });
    if (isCancelled()) return;
    if (!isFriend) {
      showLineFriendGate(lineFriendshipState === "error"
        ? "目前無法確認好友狀態，訂單尚未送出。請稍後按「重新確認好友狀態」。"
        : "尚未確認為官方 LINE 好友，訂單尚未送出。請按「確認加入官方 LINE」完成確認。",
        { allowRecheck: lineFriendshipState === "error" });
      return;
    }
    const pairingToken = getPairingTokenFromUrl();
    if (pairingToken) {
      await completeLinePairingFromPhone(pairingToken);
    } else if (pendingOrder) {
      // Consume only this page's explicit submit intent, before any async work.
      pendingLineFriendOrder = null;
      hideLineFriendGate();
      resumeOrder = true;
    } else {
      hideLineFriendGate();
    }
  } catch (error) {
    console.error("LINE 好友確認失敗:", error);
    if (!isCancelled()) showLineFriendGate(
      "好友確認未完成，訂單尚未送出。請重試；若此視窗不支援，請用 LINE 內的訂購連結開啟，原表單可先返回修改。",
      { allowRecheck: true },
    );
  } finally {
    lineFriendActionInProgress = false;
    buttons.forEach((button) => { button.disabled = false; });
    updateOrderSubmitAvailability();
  }
  // Order errors belong to checkout, not to the LINE invitation error handler.
  if (resumeOrder) await runOrderSubmission();
}

async function requestLineOfficialAccountFriendship() {
  return confirmLineOfficialAccountFriendship(true);
}

function getPairingTokenFromUrl() {
  return String(getInitialCustomerViewParams().get("pair") || "").trim();
}

async function postLinePairingAction(action, extra = {}) {
  const response = await fetch(GAS_ORDERS_API_URL + "?t=" + Date.now(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      action,
      requestSource: "customer_line_pairing",
      requestId: createGasRequestId(),
      ...extra,
    }),
  });
  const payload = await response.json();
  if (!response.ok || payload?.ok !== true || payload?.action !== action) {
    throw new Error(payload?.error || "LINE_PAIRING_UNAVAILABLE");
  }
  return payload;
}

async function createDesktopLinePairing() {
  const panel = document.getElementById("linePairingPanel");
  const status = document.getElementById("linePairingStatus");
  const qrRoot = document.getElementById("linePairingQr");
  if (panel) panel.hidden = false;
  if (status) status.textContent = "正在建立安全的 LINE 綁定碼…";

  const payload = await postLinePairingAction("createLinePairing");
  desktopPairingToken = String(payload.desktopToken || "").trim();
  if (!desktopPairingToken || !payload.mobileCode) throw new Error("LINE_PAIRING_TOKEN_MISSING");
  linePairingPollStartedAt = Date.now();
  linePairingPollFailureCount = 0;

  const pairingUrl = `${LINE_LIFF_URL}?pair=${encodeURIComponent(payload.mobileCode)}`;
  const mobileLink = document.getElementById("linePairingMobileLink");
  if (mobileLink) mobileLink.href = pairingUrl;
  if (qrRoot) {
    qrRoot.innerHTML = "";
    if (typeof QRCode !== "function") throw new Error("QR_CODE_UNAVAILABLE");
    new QRCode(qrRoot, {
      text: pairingUrl,
      width: 120,
      height: 120,
      correctLevel: QRCode.CorrectLevel.M,
    });
  }
  if (status) {
    status.textContent =
      "請用手機 LINE 掃描 QR Code；完成後這一頁會自動顯示已連結。";
  }
  scheduleLinePairingPoll();
}

function stopLinePairingPoll(message = "", clearToken = false) {
  if (linePairingPollTimer) window.clearTimeout(linePairingPollTimer);
  linePairingPollTimer = null;
  if (clearToken) desktopPairingToken = "";
  if (message) {
    const status = document.getElementById("linePairingStatus");
    if (status) status.textContent = message;
  }
}

function hasLinePairingPollExpired() {
  return (
    linePairingPollStartedAt > 0 &&
    Date.now() - linePairingPollStartedAt >= LINE_PAIRING_POLL_MAX_DURATION_MS
  );
}

function scheduleLinePairingPoll(delayMs = LINE_PAIRING_POLL_INTERVAL_MS) {
  if (linePairingPollTimer) window.clearTimeout(linePairingPollTimer);
  linePairingPollTimer = null;
  if (!desktopPairingToken || lineFriendshipState === "friend") return;
  if (hasLinePairingPollExpired()) {
    stopLinePairingPoll(
      "LINE 綁定等待已暫停，請重新整理頁面後產生新的 QR Code。",
      true,
    );
    return;
  }
  if (document.visibilityState === "hidden") return;
  linePairingPollTimer = window.setTimeout(
    pollLinePairingStatus,
    Math.max(0, Number(delayMs) || 0),
  );
}

async function pollLinePairingStatus() {
  if (!desktopPairingToken || linePairingPollInFlight) return;
  if (hasLinePairingPollExpired()) {
    stopLinePairingPoll(
      "LINE 綁定等待已暫停，請重新整理頁面後產生新的 QR Code。",
      true,
    );
    return;
  }
  if (document.visibilityState === "hidden") return;

  linePairingPollInFlight = true;
  let shouldContinuePolling = true;
  const controller =
    typeof AbortController === "undefined" ? null : new AbortController();
  const timeoutTimer = window.setTimeout(() => {
    controller?.abort();
  }, LINE_PAIRING_POLL_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(GAS_ORDERS_API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({action: "readLinePairingStatus", desktopToken: desktopPairingToken}),
      cache: "no-store",
      signal: controller?.signal,
    });
    const payload = await response.json();
    if (payload?.ok === true && payload?.paired === true) {
      lineFriendshipState = "friend";
      linePairingPollFailureCount = 0;
      shouldContinuePolling = false;
      const panel = document.getElementById("linePairingPanel");
      const status = document.getElementById("linePairingStatus");
      panel?.classList.add("is-complete");
      if (status) {
        const name = String(payload.displayName || "").trim();
        status.textContent = `${name ? name + "，" : ""}LINE 已連結，可以直接在電腦送出訂單。`;
      }
      updateOrderSubmitAvailability();
      return;
    }
    if (payload?.error === "LINE_PAIRING_EXPIRED") {
      shouldContinuePolling = false;
      stopLinePairingPoll(
        "LINE 綁定碼已過期，請重新整理頁面後產生新的 QR Code。",
        true,
      );
      return;
    }
    linePairingPollFailureCount = payload?.ok === true
      ? 0
      : linePairingPollFailureCount + 1;
  } catch (error) {
    linePairingPollFailureCount += 1;
    console.warn("等待 LINE 綁定中:", error);
  } finally {
    window.clearTimeout(timeoutTimer);
    linePairingPollInFlight = false;
    if (shouldContinuePolling && desktopPairingToken) {
      const backoffMs = Math.min(
        LINE_PAIRING_POLL_MAX_BACKOFF_MS,
        LINE_PAIRING_POLL_INTERVAL_MS *
          Math.max(1, 2 ** linePairingPollFailureCount),
      );
      scheduleLinePairingPoll(backoffMs);
    }
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    if (linePairingPollTimer) window.clearTimeout(linePairingPollTimer);
    linePairingPollTimer = null;
    return;
  }
  if (desktopPairingToken && lineFriendshipState === "pairing") {
    scheduleLinePairingPoll(0);
  }
});

async function completeLinePairingFromPhone(pairingToken) {
  if (linePairingCompletionPromise) return linePairingCompletionPromise;
  linePairingCompletionPromise = (async () => {
    const consent = document.getElementById("desktopPairingConsent");
    consent.returnValue = "cancel";
    const decision = new Promise(resolve => {
      consent.addEventListener("close", () => resolve(consent.returnValue), {once: true});
    });
    consent.showModal();
    if (await decision !== "allow") {
      hideLineFriendGate();
      document.getElementById("pairingDeclined").hidden = false;
      return false;
    }
    const idToken = liff.getIDToken?.() || "";
    const accessToken = liff.getAccessToken?.() || "";
    const payload = await postLinePairingAction("completeLinePairing", {
      mobileCode: pairingToken,
      approved: true,
      idToken,
      accessToken,
    });
    lineFriendshipState = "friend";
    const title = document.getElementById("lineFriendGateTitle");
    const addButton = document.getElementById("lineAddFriendLink");
    const recheckButton = document.getElementById("lineFriendRecheck");
    const closeButton = document.getElementById("linePairingCompleteClose");
    const hint = document.getElementById("lineFriendGateHint");
    if (title) title.textContent = "電腦已成功連結";
    if (recheckButton) recheckButton.hidden = true;
    showLineFriendGate(
      `已連結${payload.displayName ? "「" + payload.displayName + "」" : "你的 LINE"}。請回到電腦繼續填寫訂單，電腦頁面會自動更新。`,
    );
    if (addButton) addButton.hidden = true;
    if (closeButton) closeButton.hidden = false;
    if (hint) hint.textContent = "手機頁面不需要再操作，現在可以安全關閉。";
    return true;
  })();
  try {
    return await linePairingCompletionPromise;
  } finally {
    linePairingCompletionPromise = null;
  }
}

function closeLinePairingSuccessPage() {
  if (
    typeof liff !== "undefined" &&
    typeof liff.isInClient === "function" &&
    liff.isInClient() &&
    typeof liff.closeWindow === "function"
  ) {
    liff.closeWindow();
    return;
  }
  window.close();
  const message = document.getElementById("lineFriendGateMessage");
  if (message) message.textContent = "連結已完成，可以直接關閉這個頁面。";
}

function isMobileDeviceBrowser() {
  if (navigator.userAgentData?.mobile === true) return true;

  const userAgent = String(navigator.userAgent || "");
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return true;

  // iPadOS 13 之後可能使用桌面版 Safari 的 Macintosh user agent。
  return /Macintosh/i.test(userAgent) && Number(navigator.maxTouchPoints) > 1;
}

async function initializeLineExperience() {
  await initializeLiffSdk();
  const pairingToken = getPairingTokenFromUrl();
  const inLineClient = typeof liff.isInClient === "function" && liff.isInClient();
  const onMobileDevice = isMobileDeviceBrowser();
  recordOrderFunnelEvent("page_open", {
    detail: inLineClient
      ? "line_client"
      : onMobileDevice
        ? "mobile_browser"
        : "desktop_browser",
  });

  // OA 對話中的連結有時會由 LINE 內建網頁視窗開啟，此時
  // liff.isInClient() 會是 false，但它仍然是手機，不應顯示桌機 QR Code。
  if (!inLineClient && !onMobileDevice && !pairingToken) {
    lineFriendshipState = "pairing";
    await createDesktopLinePairing();
    return;
  }

  await initializeLineIdentity();
  if (lineLoginRedirectInProgress) return;
  lineFriendshipState = "unknown";
  updateOrderSubmitAvailability();

  if (!pairingToken) return;
  const isFriend = await checkLineOfficialAccountFriendship({ showGate: false });
  if (isFriend) {
    await completeLinePairingFromPhone(pairingToken);
  } else {
    showLineFriendGate(
      lineFriendshipState === "error"
        ? "目前無法確認官方 LINE 好友狀態，請稍後按「重新確認好友狀態」。"
        : "請先確認好友狀態，接著由你決定是否授權電腦。",
      { allowRecheck: lineFriendshipState === "error" },
    );
  }
}

async function recheckLineOfficialAccountFriendship() {
  return confirmLineOfficialAccountFriendship(false);
}

function setCustomerNavActive(view) {
  const isMyOrders = view === "orders";
  document
    .getElementById("orderFormTab")
    ?.classList.toggle("active", !isMyOrders);
  document
    .getElementById("myOrdersTab")
    ?.classList.toggle("active", isMyOrders);
}

function updateCustomerViewUrl(view, orderNo = "") {
  const url = new URL(window.location.href);
  if (view === "orders") {
    url.searchParams.set("view", "orders");
    if (orderNo) url.searchParams.set("order", orderNo);
    else url.searchParams.delete("order");
  } else {
    url.searchParams.delete("view");
    url.searchParams.delete("order");
  }
  window.history.replaceState({}, "", url.toString());
}

function getInitialCustomerViewParams() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("view")) return params;

  // LIFF secondary redirect 會先把路徑與查詢參數放在 liff.state。
  const liffState = params.get("liff.state");
  if (!liffState) return params;

  try {
    const decodedState = decodeURIComponent(liffState);
    const queryIndex = decodedState.indexOf("?");
    return new URLSearchParams(
      queryIndex >= 0 ? decodedState.slice(queryIndex + 1) : decodedState,
    );
  } catch (error) {
    console.warn("無法解析 LIFF 轉址狀態:", error);
    return params;
  }
}

function showOrderFormView(options = {}) {
  const orderForm = document.getElementById("orderForm");
  const myOrdersSection = document.getElementById("myOrdersSection");
  const successBlock = document.getElementById("successBlock");
  const localHistorySection = document.getElementById("historySection");
  if (orderForm) orderForm.hidden = false;
  if (myOrdersSection) myOrdersSection.hidden = true;
  if (successBlock) {
    successBlock.style.display = orderFormSupplementState.successVisible
      ? "block"
      : "none";
  }
  if (localHistorySection) {
    localHistorySection.style.display = orderFormSupplementState.historyVisible
      ? "block"
      : "none";
  }
  setCustomerNavActive("form");
  if (options.updateUrl !== false) updateCustomerViewUrl("form");
  window.scrollTo({
    top: 0,
    behavior: options.smooth === false ? "auto" : "smooth",
  });
}

function openMyOrders(orderNo = "", options = {}) {
  focusedMyOrderNo = String(orderNo || "").trim();
  const orderForm = document.getElementById("orderForm");
  const myOrdersSection = document.getElementById("myOrdersSection");
  const successBlock = document.getElementById("successBlock");
  const localHistorySection = document.getElementById("historySection");

  // 只有從訂購頁離開時才記錄，避免在「我的訂單」內重複操作時
  // 把原本應恢復的完成訂單區塊狀態覆寫成全部隱藏。
  if (!orderForm?.hidden) {
    orderFormSupplementState = {
      successVisible: successBlock?.style.display !== "none",
      historyVisible: localHistorySection?.style.display !== "none",
    };
  }

  if (orderForm) orderForm.hidden = true;
  if (myOrdersSection) myOrdersSection.hidden = false;
  if (successBlock) successBlock.style.display = "none";
  if (localHistorySection) localHistorySection.style.display = "none";
  setCustomerNavActive("orders");
  if (options.updateUrl !== false)
    updateCustomerViewUrl("orders", focusedMyOrderNo);
  window.scrollTo({
    top: 0,
    behavior: options.smooth === false ? "auto" : "smooth",
  });
  loadMyOrders({ focusOrderNo: focusedMyOrderNo });
}

function getLineAuthTokens() {
  return {
    idToken:
      typeof liff !== "undefined" && typeof liff.getIDToken === "function"
        ? liff.getIDToken() || ""
        : "",
    accessToken:
      typeof liff !== "undefined" && typeof liff.getAccessToken === "function"
        ? liff.getAccessToken() || ""
        : "",
  };
}

async function loadMyOrders(options = {}) {
  const force = options.force === true;
  const focusOrderNo = String(
    options.focusOrderNo || focusedMyOrderNo || "",
  ).trim();
  const status = document.getElementById("myOrdersStatus");
  const list = document.getElementById("myOrdersList");
  if (!list) return;

  if (myOrdersLoaded && !force) {
    renderMyOrders(focusOrderNo);
    return;
  }

  if (status) status.textContent = "正在確認 LINE 帳號並讀取訂單...";
  list.innerHTML = "";

  try {
    if (!desktopPairingToken) {
      await initializeLineIdentity();
      if (lineLoginRedirectInProgress) return;
    }
    const tokens = getLineAuthTokens();
    if (!desktopPairingToken && !tokens.idToken && !tokens.accessToken) {
      throw new Error("LINE_AUTH_REQUIRED");
    }

    const response = await fetch(GAS_ORDERS_API_URL + "?t=" + Date.now(), {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "readMyOrders",
        linePairingToken: desktopPairingToken,
        idToken: tokens.idToken,
        accessToken: tokens.accessToken,
      }),
    });
    const payload = await response.json();
    if (
      !response.ok ||
      payload?.ok !== true ||
      !Array.isArray(payload.orders)
    ) {
      throw new Error(payload?.message || "MY_ORDERS_UNAVAILABLE");
    }

    myOrdersList = payload.orders;
    myOrdersLoaded = true;
    renderMyOrders(focusOrderNo);
  } catch (error) {
    console.error("讀取我的訂單失敗:", error);
    if (status) status.textContent = "";
    list.innerHTML = `
      <div class="my-orders-error">
        <strong>目前無法讀取訂單</strong><br>
        請從 LINE 訂購連結重新開啟，或稍後再試。<br>
        <button type="button" onclick="loadMyOrders({ force: true })">重新讀取</button>
      </div>`;
  }
}

function getMyOrderStatusMeta(order) {
  const rawStatus = String(order?.orderStatus || "").trim();
  const cancelled = rawStatus.includes("取消");
  const shipped =
    !cancelled &&
    (rawStatus.includes("寄出") || Boolean(order?.actualShippingDate));
  const scheduled =
    !cancelled &&
    (shipped ||
      rawStatus.includes("安排出貨") ||
      Boolean(order?.expectedShippingDate));

  let label = rawStatus || "訂單處理中";
  if (rawStatus === "待確認") label = "訂單處理中";
  if (rawStatus === "已安排出貨") label = "出貨日期已確認";

  return {
    label,
    className: cancelled ? "cancelled" : shipped ? "shipped" : "",
    cancelled,
    shipped,
    scheduled,
  };
}

function getMyOrderPaymentLabel(order) {
  const state = String(order?.paymentState || "").trim();
  if (state === "bank_paid") return "匯款已確認";
  if (state === "bank_unpaid") return "匯款待確認";
  if (state === "cod") return "貨到付款";
  if (state === "bank_paid_cod_balance") {
    return "原款已匯款＋追加款貨到付款";
  }
  return String(
    order?.paymentStatus || order?.paymentMethod || "待確認",
  ).trim();
}

function myOrderDetailRow(label, value) {
  const normalizedValue = String(value ?? "").trim();
  if (!normalizedValue) return "";
  return `<span class="my-order-detail-label">${escapeHtml(label)}</span><span>${escapeHtml(normalizedValue)}</span>`;
}

function renderMyOrders(focusOrderNo = "") {
  const status = document.getElementById("myOrdersStatus");
  const list = document.getElementById("myOrdersList");
  if (!list) return;
  if (status) status.textContent = "";

  if (!myOrdersList.length) {
    list.innerHTML = `
      <div class="my-orders-empty">
        <strong>目前還沒有可顯示的訂單</strong><br>
        使用同一個 LINE 帳號送單後，訂單會出現在這裡。
      </div>`;
    return;
  }

  list.innerHTML = myOrdersList
    .map((order) => {
      const statusMeta = getMyOrderStatusMeta(order);
      const orderNo = String(order?.orderNo || "").trim();
      const isFocused = focusOrderNo && orderNo === focusOrderNo;
      const amount = Number(order?.finalAmount || 0).toLocaleString("zh-TW");
      const batch = order?.expectedShippingDate
        ? `確定出貨：${escapeHtml(order.expectedShippingDate)}`
        : escapeHtml(order?.requestedShippingBatchLabel || "出貨日期待確認");
      const progress = statusMeta.cancelled
        ? `<div class="my-order-progress"><span class="my-order-progress-step done">已收到</span><span class="my-order-progress-step">已取消</span><span class="my-order-progress-step">不出貨</span></div>`
        : `<div class="my-order-progress">
            <span class="my-order-progress-step done">已收到</span>
            <span class="my-order-progress-step ${statusMeta.scheduled ? "done" : ""}">日期確認</span>
            <span class="my-order-progress-step ${statusMeta.shipped ? "done" : ""}">已出貨</span>
          </div>`;

      return `
        <article class="my-order-card" id="my-order-${escapeHtmlAttribute(orderNo)}">
          <div class="my-order-card-top">
            <div class="my-order-card-heading">
              <div>
                <p class="my-order-number">訂單 ${escapeHtml(orderNo)}</p>
                <p class="my-order-date">下單時間：${escapeHtml(order?.createdAt || "")}</p>
              </div>
              <span class="my-order-status-chip ${statusMeta.className}">${escapeHtml(statusMeta.label)}</span>
            </div>
            <div class="my-order-card-summary">
              <div>
                <p class="my-order-recipient">${escapeHtml(order?.recipientName || "")}｜${escapeHtml(order?.totalBoxes || "0")} 盒</p>
                <p class="my-order-batch">${batch}</p>
              </div>
              <p class="my-order-amount">$${amount}</p>
            </div>
          </div>
          ${progress}
          <details class="my-order-details" ${isFocused ? "open" : ""}>
            <summary>查看訂單明細</summary>
            <div class="my-order-details-body">
              <div class="my-order-detail-grid">
                ${myOrderDetailRow("付款狀態", getMyOrderPaymentLabel(order))}
                ${myOrderDetailRow("付款方式", order?.paymentMethod)}
                ${myOrderDetailRow("希望寄出", order?.requestedShippingBatchLabel)}
                ${myOrderDetailRow("確定出貨", order?.expectedShippingDate)}
                ${myOrderDetailRow("實際寄出", order?.actualShippingDate)}
                ${myOrderDetailRow("物流單號", order?.trackingNo)}
                ${myOrderDetailRow("收件人", order?.recipientName)}
                ${myOrderDetailRow("聯絡電話", order?.recipientPhone)}
                ${myOrderDetailRow("配送地址", order?.recipientAddress)}
                ${myOrderDetailRow("黑貓運費", `$${Number(order?.shippingFee || 0).toLocaleString("zh-TW")}`)}
                ${myOrderDetailRow("最後更新", order?.lastUpdatedAt)}
                ${myOrderDetailRow("備註", order?.customerNote)}
               </div>
              <div class="my-order-items"><strong>商品明細</strong>\n${escapeHtml(order?.itemsDisplaySummary || order?.itemsSummary || "無商品資料")}</div>
            </div>
          </details>
        </article>`;
    })
    .join("");

  if (focusOrderNo) {
    window.requestAnimationFrame(() => {
      document
        .getElementById(`my-order-${focusOrderNo}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
}

function applyCustomerPublicConfig() {
  const brandName = String(ORDER_SYSTEM_CONFIG.brandName || "").trim();
  const siteTitle = String(
    ORDER_SYSTEM_CONFIG.publicSiteTitle || `${brandName}訂購系統`,
  ).trim();
  if (siteTitle) {
    document.title = siteTitle;
    const heading = document.getElementById("publicSiteTitle");
    if (heading) heading.textContent = siteTitle;
  }
  document
    .querySelectorAll(".line-friend-gate-brand, .my-orders-eyebrow")
    .forEach((element) => {
      if (brandName) element.textContent = brandName;
    });
  const banner = document.querySelector(".product-banner img");
  const bannerUrl = String(
    ORDER_SYSTEM_CONFIG.assets?.bannerImageUrl || "",
  ).trim();
  if (banner && bannerUrl) {
    banner.src = bannerUrl;
    banner.alt = `${brandName}商品示意`;
  }
}

// ⚡ 核心修復：DOMContentLoaded 時啟動 LIFF 與基礎事件綁定
async function initializeOrderPage() {
  applyCustomerPublicConfig();
  console.log("DOM 載入完成，啟動 LIFF 初始化...");
  // LINE 導引按鈕必須最先綁定，不能被商品、地址或其他外部套件的
  // 初始化錯誤連帶中斷。
  document
    .getElementById("lineFriendRecheck")
    ?.addEventListener("click", recheckLineOfficialAccountFriendship);
  document
    .getElementById("lineAddFriendLink")
    ?.addEventListener("click", requestLineOfficialAccountFriendship);
  document
    .getElementById("lineFriendCancel")
    ?.addEventListener("click", cancelPendingLineFriendOrder);
  document
    .getElementById("linePairingCompleteClose")
    ?.addEventListener("click", closeLinePairingSuccessPage);

  // 正式商品載入前只顯示讀取狀態，避免舊備援庫存被誤認為即時資料。
  renderPublicProductCatalog();

  // LINE 內直接取得身分；外部瀏覽器改走手機掃碼綁定。
  initializeLineExperience()
    .catch((error) => {
      console.error("LINE 使用情境初始化失敗:", error);
      recordOrderFunnelEvent("liff_error", {
        errorCode: error?.code || error?.message || "LIFF_INIT_FAILED",
      });
      lineFriendshipState = "error";
      const status = document.getElementById("linePairingStatus");
      if (status) status.textContent = "LINE 綁定服務暫時無法使用，請稍後重新整理。";
    });

  const initialViewParams = getInitialCustomerViewParams();
  if (initialViewParams.get("view") === "orders") {
    openMyOrders(initialViewParams.get("order") || "", {
      updateUrl: false,
      smooth: false,
    });
  }

  fetchPublicProductCatalog().then(renderPublicProductCatalog);

  // 2. 初始化台灣地址選擇器
  if (
    document.getElementById("twzipcode_wrap") &&
    typeof TwCitySelector === "function"
  ) {
    citySelector = new TwCitySelector({
      el: "#twzipcode_wrap",
      elCounty: ".county",
      elDistrict: ".district",
      hasZipcode: false,
    });
  }

  restoreOrderDraftFields();

  // 3. 讀取可選的希望寄出批次
  document
    .getElementById("shippingBatchRetry")
    ?.addEventListener("click", fetchShippingBatches);
  fetchShippingBatches();

  const addressDetailInput = document.getElementById("address_detail");
  if (addressDetailInput)
    addressDetailInput.addEventListener("input", calculate);
  const addressSelectorWrap = document.getElementById("twzipcode_wrap");
  if (addressSelectorWrap)
    addressSelectorWrap.addEventListener("change", calculate);

  // 4. 監聽付款方式變更與表單送出事件
  const paymentMethodSelect = document.getElementById("paymentMethod");
  if (paymentMethodSelect) {
    paymentMethodSelect.addEventListener("change", handlePaymentChange);
    handlePaymentChange(); // 初始執行一次
  }

  const orderForm = document.getElementById("orderForm");
  if (orderForm) {
    orderForm.addEventListener("submit", submitOrder);
    orderForm.addEventListener("input", scheduleOrderDraftSave);
    orderForm.addEventListener("change", scheduleOrderDraftSave);
    orderForm.addEventListener(
      "input",
      () => recordOrderFunnelEvent("form_started"),
      { once: true },
    );
  }

}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeOrderPage);
} else {
  initializeOrderPage();
}

function getActivePublicProducts() {
  const stocked = new Set(PUBLIC_PRODUCT_CATALOG.filter(p => p.active && p.parentId && p.stock !== 0).map(p => p.parentId));
  return PUBLIC_PRODUCT_CATALOG.filter(
    (product) =>
      product.active === true &&
      (!Number.isInteger(product.stock) || product.stock > 0 || stocked.has(product.parentId)),
  ).sort((a, b) => a.sortOrder - b.sortOrder);
}

async function fetchPublicProductCatalog() {
  publicProductCatalogState = "loading";
  updateOrderSubmitAvailability();
  try {
    const requestUrl = new URL(GAS_ORDERS_API_URL);
    requestUrl.searchParams.set("action", "readPublicProductCatalog");
    requestUrl.searchParams.set("t", String(Date.now()));
    addGasGetTraceContext(requestUrl, "customer_product_catalog");

    const { response, payload } =
      await fetchGasJsonGetWithRetry(requestUrl);

    if (
      !response.ok ||
      payload?.ok !== true ||
      payload?.action !== "readPublicProductCatalog" ||
      !Array.isArray(payload.products)
    ) {
      throw new Error("PRODUCT_CATALOG_UNAVAILABLE");
    }

    const products = payload.products.map(normalizePublicCatalogProduct);

    PUBLIC_PRODUCT_CATALOG = products;
    publicProductCatalogState = "ready";
    applyPublicSiteSettings(payload.siteSettings);
    recordOrderFunnelEvent("catalog_ready", {
      detail: String(products.filter((product) => product.active).length),
    });
    return true;
  } catch (error) {
    console.warn("商品清單讀取失敗，停止顯示及訂購商品：", error);
    recordOrderFunnelEvent("catalog_fallback", {
      errorCode: error?.message || "PRODUCT_CATALOG_UNAVAILABLE",
    });
    PUBLIC_PRODUCT_CATALOG = [];
    activeSeasonalShippingRates = null;
    renderSeasonalShippingNotice();
    publicProductCatalogState = "error";
    return false;
  } finally {
    updateOrderSubmitAvailability();
  }
}

async function retryPublicProductCatalog() {
  if (publicProductCatalogState === "loading") return;
  PUBLIC_PRODUCT_CATALOG = [];
  publicProductCatalogState = "loading";
  renderPublicProductCatalog();
  await fetchPublicProductCatalog();
  renderPublicProductCatalog();
}

let activeSeasonalShippingRates = null;

function getMikanShippingCopy(products) {
  // A sold-out variant can still be visible beside another available variant.
  const available = products.filter(p => p.active && p.stock !== 0 &&
    (p.shippingProfile || getSeasonalShippingProfile(p.variety)) === "mikan");
  const hasPack = (weight, rule) => available.some(p =>
    (p.count || p.grade || "").replace(/\s/g, "") === weight && p.shippingRule === rule);
  const five = hasPack("5斤", "half_6");
  const ten = hasPack("10斤", "standard_3");
  if (five && ten) return {
    hint: "五斤裝和十斤裝可混搭，寄本島同一地址每滿 30 斤免運。",
    example: "十斤裝 1 盒相當於五斤裝 2 盒。例如五斤裝 2 盒加十斤裝 2 盒，剛好 30 斤。剩餘重量另計運費。",
  };
  if (ten) return {
    hint: "寄本島同一地址，十斤裝每滿 3 盒免運。",
    example: "十斤裝 1 盒按五斤等量 2 盒計算運費。",
  };
  if (five) return { hint: "本島同一地址每滿五斤裝 6 盒免運。", fiveOnly: true };
  return { hint: "運費依各商品標示的規則計算。", unavailable: !available.length };
}

function renderSeasonalShippingNotice() {
  const panel = document.getElementById("seasonal-shipping-notice");
  const legacy = document.getElementById("legacy-shipping-notice");
  if (!panel || !legacy) return;
  const listed = PUBLIC_PRODUCT_CATALOG.filter(product => product.active);
  const profile = (listed[0]?.shippingProfile || getSeasonalShippingProfile(listed[0]?.variety));
  const rates = activeSeasonalShippingRates?.[profile];
  const show = !!rates && listed.every(product =>
    (product.shippingProfile || getSeasonalShippingProfile(product.variety)) === profile &&
    ["standard_3", "half_6", "full_1"].includes(product.shippingRule));
  panel.hidden = !show;
  legacy.hidden = show;
  const legacyMikan = document.getElementById("legacy-mikan-shipping-note");
  const mikan = getMikanShippingCopy(listed);
  if (legacyMikan) {
    legacyMikan.hidden = !!mikan.unavailable;
    legacyMikan.textContent = "柑橘類：" + mikan.hint + (mikan.example || "剩餘盒數另計運費。") + "離島依離島費率計算。";
  }
  if (!show) {
    panel.innerHTML = "";
    return;
  }

  const isMikan = profile === "mikan";
  const names = isMikan ? ["五斤等量 1～2 盒", "五斤等量 3～4 盒", "五斤等量 5 盒", "滿一箱（五斤等量 6 盒）"]
    : ["1 個運費箱數", "2 個運費箱數", "滿一箱（3 個運費箱數）"];
  const money = amount => amount === 0 ? "免運" : `$${amount.toLocaleString("zh-TW")}`;
  const priceLines = rates.main.map((fee, index) =>
    `<li>${names[index]}：本島 ${money(fee)}，離島 ${money(rates.island[index])}</li>`).join("");
  const example = mikan.fiveOnly
    ? `例如：五斤裝 8 盒寄到同一個本島地址，其中 6 盒免運，剩下 2 盒${rates.main[0] === 0 ? "也免運" : `加收 ${money(rates.main[0])} 運費`}。`
    : mikan.example;
  const freeShippingDetails = isMikan
    ? `<br><h3 style="background-color: var(--accent-color)">免運規則</h3>
       <p class="highlight-red">${mikan.fiveOnly ? "本島同地址每滿 6 盒五斤等量免運" : mikan.hint}</p>
       ${example ? `<p>${example}</p>` : ""}`
    : "<p>一般禮盒每盒為 1 個運費箱數，採半箱規則的商品每盒為 0.5 個。每滿一箱套用滿箱費率，剩餘盒數另計。</p>";
  panel.innerHTML = `<h3>${escapeHtml([...new Set(listed.map(p => p.variety))].join("、"))}運費說明</h3>
    <p>黑貓宅急便常溫配送，同一地址合併計算。</p>
    <ul style="padding-left:20px;margin:6px 0">${priceLines}</ul>
    ${freeShippingDetails}
    <p>貨到付款每筆加 $30。</p>`;
}

function applyPublicSiteSettings(siteSettings) {
  activeSeasonalShippingRates = siteSettings?.seasonalShippingRates || null;
  renderSeasonalShippingNotice();
  const bannerUrl = String(siteSettings?.bannerImageUrl ?? "").trim();
  const bannerImg = document.querySelector(".product-banner img");
  if (bannerImg && bannerUrl) {
    const assets = ORDER_SYSTEM_CONFIG.assets || {};
    bannerImg.src = bannerUrl === assets.bannerSourceUrl && assets.bannerImageUrl
      ? assets.bannerImageUrl : bannerUrl;
  }
}

function normalizePublicCatalogProduct(product) {
  const stockValue =
    product?.stock === null || product?.stock === ""
      ? null
      : Number(product?.stock);

  return {
    id: String(product?.id ?? "").trim(),
    parentId: String(product?.parentId || ""),catalogDisplay:product?.catalogDisplay,catalogGroupOptions:product?.catalogGroupOptions,
    shippingProfile: String(product?.shippingProfile || ""),
    code: String(product?.code ?? "").trim(),
    variety: String(product?.variety ?? "").trim(),
    category: normalizePublicProductCategory(product?.category),
    productSeries: String(product?.productSeries ?? "").trim(),
    imageUrl: normalizePublicProductImageUrl(product?.imageUrl),
    coverUrl: normalizePublicProductImageUrl(product?.coverUrl),
    inventoryUnit: product?.inventoryUnit === 'fruit' ? 'fruit' : 'box',
    stockPoolKey: String(product?.stockPoolKey || ''),
    unitsPerBox: Number(product?.unitsPerBox || 1),
    availableUnits: Number.isSafeInteger(product?.availableUnits) ? product.availableUnits : null,
    shippingRule: getPublicProductShippingRule(product),
    grade: String(product?.grade ?? "").trim(),
    weight: "",
    count: String(product?.count ?? "").trim(),
    price: Number(product?.price),
    stock: Number.isInteger(stockValue) && stockValue >= 0 ? stockValue : null,
    active: product?.active === true,
    sortOrder: Number(product?.sortOrder),
  };
}

function normalizePublicProductCategory(category) {
  const text = String(category ?? "").trim();
  if (text === "兩粒裝" || text === "兩顆裝" || text === "兩顆禮盒") {
    return "兩粒禮盒";
  }
  return text || "一般禮盒";
}

function isTwoPieceCategory(category) {
  return normalizePublicProductCategory(category) === "兩粒禮盒";
}

function getPublicProductShippingRule(product) {
  if (getSeasonalShippingProfile(product?.variety) === "mikan" && product?.count === "30斤") return "full_1";
  return product?.shippingRule || (isTwoPieceCategory(product?.category) ||
    (getSeasonalShippingProfile(product?.variety) === "mikan" && product?.count === "5斤") ? "half_6" : "standard_3");
}

function renderPublicProductCatalog() {
  const sectionRoot = document.getElementById("productCatalogSections");
  const tabsRoot = document.getElementById("productVarietyTabs");
  if (!sectionRoot || !tabsRoot) return;

  if (publicProductCatalogState !== "ready") {
    tabsRoot.innerHTML = "";
    sectionRoot.innerHTML =
      publicProductCatalogState === "error"
        ? `
          <div class="product-catalog-status product-catalog-status-error" role="alert">
            <strong>目前無法取得商品資料</strong>
            <span>為避免顯示錯誤庫存，商品已暫停顯示，請稍後重試。</span>
            <button type="button" onclick="retryPublicProductCatalog()">重新讀取商品</button>
          </div>
        `
        : `
          <div class="product-catalog-status" role="status" aria-live="polite">
            <strong>商品載入中</strong>
            <span>正在取得最新商品與庫存資料，請稍候。</span>
          </div>
        `;
    calculate();
    return;
  }

  const selectedBeforeRender = getSelectedQuantitiesByCode();
  const products = getActivePublicProducts();
  if (!products.length) {
    tabsRoot.innerHTML = "";
    sectionRoot.innerHTML = '<div class="product-catalog-status">目前沒有上架且可訂購的商品。</div>';
    calculate();
    return;
  }
  const groups = groupProductsByVariety(products);
  tabsRoot.innerHTML = "";

  sectionRoot.innerHTML = `
    ${groups.map(renderProductVarietyPanel).join("")}
  `;
  const draftSelected = getCachedOrderDraft()?.productQuantities || {};
  applySelectedQuantitiesByCode(
    Object.keys(selectedBeforeRender).length
      ? selectedBeforeRender
      : draftSelected,
  );
  calculate();
}

function groupProductsByVariety(products) {
  const groupMap = Object.create(null);
  products.forEach((product) => {
    if (!groupMap[product.variety]) {
      groupMap[product.variety] = [];
    }
    groupMap[product.variety].push(product);
  });
  return Object.keys(groupMap).map((variety) => ({
    variety,
    products: groupMap[variety],
  }));
}

function renderProductVarietyPanel(group) {
  const hasLowStock = group.products.some(shouldShowLowStock);
  const hasTwoPiece = group.products.some((product) =>
    isTwoPieceCategory(product.category),
  );
  const hint = (group.products[0]?.shippingProfile || getSeasonalShippingProfile(group.variety)) === "mikan"
    ? getMikanShippingCopy(group.products).hint
    : hasTwoPiece
      ? "兩顆裝禮盒可跨級別搭配，合計須為 2 的倍數；運費依各商品標示的規則計算。"
    : hasLowStock
      ? "因氣候影響，產量減少限量供應，有需要的朋友請提前訂購"
      : "可直接調整盒數，系統會自動計算運費。";

  return `
    <section class="product-order-panel product-variety-panel">
      <div class="product-category-heading">
        <div>
          <h2>${escapeHtml(group.variety)}</h2>
        </div>
        <span>${hasLowStock ? "部分庫存有限" : "本期供應"}</span>
      </div>
      <div class="product-panel-hint">${hint}</div>
      <div class="product-direct-list">
        ${groupPublicProductPackaging(group.products).map(renderPublicProductCard).join("")}
      </div>
    </section>
  `;
}

function renderDirectProductRow(product) {
  return renderPublicProductCard([product]);
}

function normalizePublicProductImageUrl(value) {
  const url = String(value ?? "").trim();
  if (/^https:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      return parsed.username || parsed.password ? "" : parsed.href;
    } catch (_) { return ""; }
  }
  // Repository-owned image assets only; never accept script or protocol-relative URLs.
  return /^assets\/[A-Za-z0-9_./-]+$/.test(url) && !url.includes("..") ? url : "";
}

function getPublicPackagingLabel(product) {
  const display=catalogProjection_(product);
  if(product.catalogDisplay||product.catalogGroupOptions)return display.label||display.style;
  if(product.shippingProfile==='mikan'||['日本蜜柑','火燒柑'].includes(product.variety))return display.style;
  const label = String(product?.productSeries || "").trim();
  // Existing pear gift-box SKUs predate packaging metadata. Keep their codes
  // and stored names intact while exposing the gift/premium selector.
  if (!label && ["牛奶梨", "蔗香梨"].includes(product?.variety)) return "禮盒版";
  if (product.parentId) return label;
  const labels = product?.variety === "日本蜜柑" ? ["禮盒版", "Ｑ版", "火燒柑"] : ["禮盒版", "精裝版"];
  return labels.includes(label) ? label : "";
}

function getPublicPackagingGroupKey(product) {
  if (product.parentId) return "product:" + product.parentId;
  return JSON.stringify([
    product.variety,
    String(product.grade).replace(/\s+/g, "").toUpperCase(),
    normalizePublicProductCategory(product.category),
    product.count,
  ]);
}

function groupPublicProductPackaging(products) {
  const candidates = new Map();
  products.forEach((product) => {
    if (!getPublicPackagingLabel(product)) return;
    const key = getPublicPackagingGroupKey(product);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(product);
  });
  const emitted = new Set();
  const groups = [];
  products.forEach((product) => {
    const key = getPublicPackagingGroupKey(product);
    const variants = candidates.get(key) || [];
    const labels = variants.map(getPublicPackagingLabel);
    // Missing or duplicate packaging metadata must not hide/merge distinct SKUs.
    if (!getPublicPackagingLabel(product) || new Set(labels).size !== variants.length) {
      groups.push([product]);
    } else if (!emitted.has(key)) {
      emitted.add(key);
      if (product.parentId) { groups.push(variants); return; }
      const order = ["禮盒版", "精裝版", "Q版", "Ｑ版", "火燒柑"];
      groups.push(variants.slice().sort((a, b) =>
        order.indexOf(getPublicPackagingLabel(a)) - order.indexOf(getPublicPackagingLabel(b))));
    }
  });
  return groups;
}

function renderPublicProductCard(variants) {
  const first = variants[0];
  const key = variants.length > 1 ? getPublicPackagingGroupKey(first) : `sku:${first.id}`;
  const selectedId = variants.some((item) => item.id === publicPackagingSelection.get(key))
    ? publicPackagingSelection.get(key) : (variants.find(item => item.stock !== 0) || first).id;
  const packaging = getPublicPackagingLabel(first);
  const title = `${first.variety} ${first.grade}${(first.shippingProfile === "mikan" || first.variety === "日本蜜柑") ? "裝" : ""}`;
  const configured=variants.some(item=>item.catalogDisplay||item.catalogGroupOptions);
  const cardTitle=configured?(variants.length===1?catalogProjection_(first).label||first.variety:first.variety):
    first.grade+((first.shippingProfile==='mikan'||['日本蜜柑','火燒柑'].includes(first.variety))?'裝':'');
  const selector = packaging && (variants.length>1||first.catalogGroupOptions?.fields?.variants==='always'||(!configured&&['牛奶梨','蔗香梨'].includes(first.variety))) ? `
    <label class="product-packaging-label">包裝
      <select class="product-packaging-select" aria-label="${escapeHtmlAttribute(title)} 包裝"
        onchange="selectPublicProductPackaging(this)" ${variants.length === 1 ? "disabled" : ""}>
        ${variants.map((item) => `<option value="${escapeHtmlAttribute(item.id)}"${item.id === selectedId ? " selected" : ""}>${escapeHtml(getPublicPackagingLabel(item))}</option>`).join("")}
      </select>
    </label>` : "";
  return `
    <article class="product-direct-row product-photo-card${isTwoPieceCategory(first.category) ? " product-direct-row-featured" : ""}"
      data-packaging-group="${escapeHtmlAttribute(key)}">
      <div class="product-card-heading">
        <div class="product-grade-price-row">
          <h3 aria-label="${escapeHtmlAttribute(title)}">${escapeHtml(cardTitle)}</h3>
          <div class="product-card-prices" aria-live="polite">
            ${variants.map((item) => `<span class="product-direct-price product-card-price" data-product-id="${escapeHtmlAttribute(item.id)}"${item.id !== selectedId ? " hidden" : ""}>$${Number.isFinite(item.price) ? item.price.toLocaleString() : "0"}<small>／${escapeHtml(catalogProjection_(item).unit)}</small></span>`).join("")}
          </div>
        </div>
        ${selector}
      </div>
      ${variants.map((item) => renderPublicProductVariant(item, item.id !== selectedId, variants)).join("")}
    </article>`;
}

function selectPublicProductPackaging(select) {
  setPublicProductPackaging(select.closest(".product-photo-card"), select.value);
}

function selectPublicPackagingPhoto(button) {
  const card = button.closest(".product-photo-card");
  if (setPublicProductPackaging(card, button.dataset.variantId)) {
    const activePhoto = [...card.querySelectorAll(".product-variant-pane:not([hidden]) .product-packaging-thumb")]
      .find(photo => photo.dataset.variantId === button.dataset.variantId);
    activePhoto?.focus({ preventScroll: true });
  }
}

function setPublicProductPackaging(card, productId) {
  if (!card) return false;
  const panes = [...card.querySelectorAll(".product-variant-pane, .product-card-price")];
  if (!panes.some(pane => pane.dataset.productId === productId)) return false;
  publicPackagingSelection.set(card.dataset.packagingGroup, productId);
  const select = card.querySelector(".product-packaging-select");
  if (select) select.value = productId;
  panes.forEach(pane => {
    pane.hidden = pane.dataset.productId !== productId;
    if (!pane.hidden) setPublicProductPhoto(pane, "variant");
  });
  return true;
}

function setPublicProductPhoto(pane, kind) {
  const frames = [...(pane.querySelectorAll?.("[data-photo-kind]") || [])];
  if (!frames.length) return;
  const showingCover = kind === "cover" && frames.some(frame => frame.dataset.photoKind === "cover");
  frames.forEach(frame => { frame.hidden = (frame.dataset.photoKind === "cover") !== showingCover; });
  for (const button of pane.querySelectorAll(".product-packaging-thumb")) {
    button.setAttribute("aria-pressed", String(button.hasAttribute("data-cover-photo")
      ? showingCover : !showingCover && button.dataset.variantId === pane.dataset.productId));
  }
}

function selectPublicProductCover(button) {
  setPublicProductPhoto(button.closest(".product-variant-pane"), "cover");
}

function getPublicProductCover(variants) {
  return variants.find(product => product.coverUrl)?.coverUrl || "";
}

function renderPublicPackagingPhotos(variants, currentId) {
  const cover = getPublicProductCover(variants);
  if (!cover && !variants.some(product => product.imageUrl)) return "";
  const coverThumb = cover ? `<button type="button" class="product-packaging-thumb" aria-label="主照片"
    aria-pressed="true" data-cover-photo onclick="selectPublicProductCover(this)"><img src="${escapeHtmlAttribute(cover)}" alt=""
    loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="handlePublicProductImageError(this)"><span class="product-photo-empty" hidden>主照片</span></button>` : "";
  return `<div class="product-packaging-photos" aria-label="商品與包裝照片">${coverThumb}${variants.map(product => {
    const label = escapeHtml(getPublicPackagingLabel(product) || product.productSeries || product.count);
    const image = product.imageUrl ? `<img src="${escapeHtmlAttribute(product.imageUrl)}" alt=""
      loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="handlePublicProductImageError(this)">` : "";
    return `<button type="button" class="product-packaging-thumb" aria-label="${label}"
      aria-pressed="${!cover && product.id === currentId}" data-variant-id="${escapeHtmlAttribute(product.id)}"
      onclick="selectPublicPackagingPhoto(this)">${image}<span class="product-photo-empty"${image ? " hidden" : ""}>${label}</span></button>`;
  }).join("")}</div>`;
}

function handlePublicProductImageError(image) {
  image.hidden = true;
  const fallback = image.parentElement.querySelector(".product-photo-empty");
  if (fallback) fallback.hidden = false;
}

function renderPublicProductVariant(product, hidden, variants = [product]) {
  const cover = getPublicProductCover(variants);
  const display=catalogProjection_(product);
  const configured=!!(product.catalogDisplay||product.catalogGroupOptions);
  const isTwoPiece = isTwoPieceCategory(product.category);
  const categoryBadge = isTwoPiece
    ? '<span class="product-direct-badge">兩顆裝</span>'
    : "";
  const stockText = shouldShowLowStock(product)
    ? `<div class="product-direct-meta"><span class="product-direct-stock">剩 ${product.stock} 盒</span></div>`
    : "";
  return `
    <div class="product-variant-pane" data-product-id="${escapeHtmlAttribute(product.id)}"${hidden ? " hidden" : ""}>
      <div class="product-variant-main">
        ${cover ? `<div class="product-photo-frame" data-photo-kind="cover"><img src="${escapeHtmlAttribute(cover)}"
          alt="${escapeHtmlAttribute([product.variety, product.grade, '主照片'].join(' '))}"
          loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="handlePublicProductImageError(this)">
          <span class="product-photo-empty" hidden>主照片暫時無法載入</span></div>` : ""}
        <div class="product-photo-frame" data-photo-kind="variant"${cover ? " hidden" : ""}>
          ${product.imageUrl ? `<img src="${escapeHtmlAttribute(product.imageUrl)}"
            alt="${escapeHtmlAttribute([product.variety, product.grade, product.productSeries].filter(Boolean).join(" "))}"
            loading="lazy" decoding="async" referrerpolicy="no-referrer"
            onerror="handlePublicProductImageError(this)" />` : ""}
          <span class="product-photo-empty"${product.imageUrl ? " hidden" : ""}>商品照片尚未提供</span>
        </div>
        <div class="product-variant-details" aria-live="polite">
          ${categoryBadge}
          ${!configured && product.productSeries && !getPublicPackagingLabel(product) ? `<div class="product-direct-count">${escapeHtml(product.productSeries)}</div>` : ""}
          <div class="product-direct-count product-packaging-summary">${(configured || product.shippingProfile === "mikan" || ["日本蜜柑","火燒柑"].includes(product.variety)) ? "" : `${escapeHtml(product.count)}裝・`}${escapeHtml(publicGroupShippingLabel(product))}</div>
          ${renderPublicPackagingPhotos(variants, product.id)}
          ${stockText}
        </div>
      </div>
      <div class="product-direct-qty-row">
        <div class="cart-product-controls">
          <div class="qty-control">
            <button type="button" class="qty-btn" aria-label="減少一盒" onclick="stepQty(this, -1)">−</button>
            <input class="product-cart-draft" type="number" min="1" step="1" value="1"
              aria-label="${escapeHtmlAttribute([product.variety, product.grade, product.productSeries, "訂購盒數"].filter(Boolean).join(" "))}">
            <button type="button" class="qty-btn" aria-label="增加一盒" onclick="stepQty(this, 1)">+</button>
          </div>
          <button type="button" class="cart-primary-button" ${product.stock === 0 ? "disabled" : ""} onclick="addPublicProductToCart(this)">${product.stock === 0 ? "此款已售完" : "加入購物車"}</button>
        </div>
        <div class="product-committed-qty" hidden>${renderQtyControl(product, "qty-input product-direct-input")}</div>
        <p class="cart-product-feedback" role="status" hidden></p>
      </div>
    </div>
  `;
}

function addPublicProductToCart(button) {
  const pane = button.closest(".product-variant-pane");
  const draft = pane.querySelector(".product-cart-draft");
  const feedback = pane.querySelector(".cart-product-feedback");
  const product = getPublicProductById(pane.dataset.productId);
  if (!product) return;
  const quantity = draft.valueAsNumber;
  const remaining = getRemainingStock(product);
  feedback.hidden = false;
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    feedback.textContent = "請輸入 1 盒以上的整數。";
    return;
  }
  if (remaining !== null && quantity > remaining) {
    feedback.textContent = remaining ? `這個包裝目前還可加 ${remaining} 盒。` : "這個包裝目前無法再加購。";
    return;
  }
  const total = getSelectedProductQty(product.id) + quantity;
  if (!Number.isSafeInteger(total)) {
    feedback.textContent = "盒數過多，請輸入較小的數量。";
    return;
  }
  syncAndCalculate(product.id, total);
  scheduleOrderDraftSave();
  draft.value = "1";
  feedback.textContent = `已加入 ${quantity} 盒。`;
}

function changePublicCartQuantity(button, step) {
  const id = button.dataset.productId;
  const quantity = getSelectedProductQty(id);
  syncAndCalculate(id, step === 0 ? 0 : Math.max(0, quantity + step));
  scheduleOrderDraftSave();
  const summary = document.getElementById("selectedProductSummary");
  const replacement = [...summary.querySelectorAll("button[data-product-id]")].find(control =>
    control.dataset.productId === id && control.dataset.cartStep === button.dataset.cartStep);
  (replacement || summary).focus({ preventScroll: true });
}

function getCategoryDisplayName(category) {
  return isTwoPieceCategory(category) ? "兩顆裝禮盒" : category;
}

function getProductDisplayLabel(product) {
  const label=catalogProjection_(product).label
  if(label)return label+'｜$'+Number(product.price).toLocaleString('zh-TW')
  const category = isTwoPieceCategory(product.category)
    ? "兩顆裝"
    : product.variety;
  const priceText = Number.isFinite(product.price)
    ? product.price.toLocaleString()
    : "0";
  return [category, product.grade, product.productSeries, product.count, `$${priceText}`].filter(Boolean).join("｜");
}

function renderProductOption(product, selectedId = "") {
  const stockText = shouldShowLowStock(product)
    ? `｜剩 ${product.stock} 盒`
    : "";
  const disabledText =
    product.stock === 0 && product.id !== selectedId ? " disabled" : "";
  const selectedText = product.id === selectedId ? " selected" : "";
  return `<option value="${escapeHtmlAttribute(product.id)}"${selectedText}${disabledText}>${escapeHtml(getProductDisplayLabel(product))}${stockText}</option>`;
}

function hasFiniteStock(product) {
  return Number.isInteger(product.stock) && product.stock >= 0;
}

function shouldShowLowStock(product) {
  return (
    hasFiniteStock(product) &&
    product.stock < LOW_STOCK_DISPLAY_THRESHOLD
  );
}

function getSelectedProductQty(id) {
  const hiddenInput = findQtyInputByDataValue("id", id, ".qty-input");
  return parseInt(hiddenInput?.value || "0", 10) || 0;
}

function getAvailableBoxesForSelection(product, quantities = getSelectedProductQty) {
  if (!hasFiniteStock(product)) return null;
  if (product.inventoryUnit !== 'fruit') return product.stock;
  if (!product.stockPoolKey || !Number.isSafeInteger(product.availableUnits) ||
      !Number.isSafeInteger(product.unitsPerBox) || product.unitsPerBox < 1) return 0;
  const usedByOthers = PUBLIC_PRODUCT_CATALOG.reduce((used, other) =>
    other.id !== product.id && other.inventoryUnit === 'fruit' && other.stockPoolKey === product.stockPoolKey
      ? used + Math.max(0, quantities(other.id)) * other.unitsPerBox : used, 0);
  return Math.max(0, Math.floor((product.availableUnits - usedByOthers) / product.unitsPerBox));
}

function getRemainingStock(product) {
  const available = getAvailableBoxesForSelection(product);
  return available === null ? null : Math.max(0, available - getSelectedProductQty(product.id));
}

function renderHiddenQtyInput(product) {
  return renderQtyControl(product, "qty-input");
}

function getPublicProductById(id) {
  return PUBLIC_PRODUCT_CATALOG.find((product) => product.id === id) || null;
}

function renderSelectedProductList() {
  renderSelectedProductSummary();
}

function getSelectedOrderItemsFromHiddenInputs() {
  return [...document.querySelectorAll(".qty-input")]
    .map((input) => ({
      id: input.getAttribute("data-id"),
      variety: input.getAttribute("data-variety"),
      category: input.getAttribute("data-category"),
      level: input.getAttribute("data-level"),
      count: input.getAttribute("data-count"),
      price: parseInt(input.getAttribute("data-price"), 10) || 0,
      stock: parseOptionalInteger(input.getAttribute("data-stock")),
      qty: parseInt(input.value, 10) || 0,
    }))
    .filter((item) => item.qty > 0);
}

function renderSelectedProductSummary() {
  const summary = document.getElementById("selectedProductSummary");
  if (!summary) return;

  const items = getSelectedOrderItemsFromHiddenInputs();
  const totalBoxes = items.reduce((sum, item) => sum + item.qty, 0);
  const subtotal = items.reduce((sum, item) => sum + item.qty * item.price, 0);
  const cartShortcut = document.getElementById("publicCartShortcut");
  if (cartShortcut) {
    cartShortcut.hidden = !totalBoxes;
    cartShortcut.textContent = `查看購物車 · ${totalBoxes} 盒`;
  }
  if (!items.length) {
    summary.innerHTML = `
      <h2 class="selected-summary-title">購物車</h2>
      <div class="selected-summary-empty">購物車目前沒有商品。</div>
    `;
    return;
  }

  const selectionState = getTwoPieceSelectionState(items);
  const twoPieceProgress =
    selectionState.twoPieceBoxes === 0
      ? ""
      : selectionState.isComplete
        ? `
          <div class="two-piece-progress two-piece-progress-complete" role="status">
            ✓ 兩粒禮盒已完成 ${selectionState.completedGroups} 組
          </div>
        `
        : `
          <div class="two-piece-progress two-piece-progress-warning" role="alert">
            ⚠️ 兩粒禮盒已選 ${selectionState.twoPieceBoxes}／${selectionState.nextGroupTarget} 盒，
            請再選購 ${selectionState.remainingBoxes} 盒兩粒禮盒，完成一組後即可送出訂單。
          </div>
        `;

  summary.innerHTML = `
    <h2 class="selected-summary-title">購物車</h2>
    ${twoPieceProgress}
    <div class="selected-summary-list">
      ${items
        .map((item) => {
          const product = getPublicProductById(item.id);
          const label = product ? getProductDisplayLabel(product) : item.level;
          const stockText = product && shouldShowLowStock(product)
            ? `<span class="selected-summary-stock">剩 ${getRemainingStock(product)} 盒</span>`
            : "";
          return `
            <div class="selected-summary-item">
              <span>${escapeHtml(label)}</span>
              <div class="cart-line-controls" aria-label="調整 ${escapeHtmlAttribute(label)}">
                <button type="button" data-product-id="${escapeHtmlAttribute(item.id)}" data-cart-step="-1"
                  aria-label="減少 ${escapeHtmlAttribute(label)} 一盒" onclick="changePublicCartQuantity(this, -1)">−</button>
                <strong aria-label="目前 ${item.qty} ${escapeHtmlAttribute(product?catalogProjection_(product).unit:"盒")}">${item.qty} ${escapeHtml(product?catalogProjection_(product).unit:"盒")}</strong>
                <button type="button" data-product-id="${escapeHtmlAttribute(item.id)}" data-cart-step="1"
                  aria-label="增加 ${escapeHtmlAttribute(label)} 一盒" onclick="changePublicCartQuantity(this, 1)">+</button>
                <button type="button" data-product-id="${escapeHtmlAttribute(item.id)}" data-cart-step="0"
                  aria-label="移除 ${escapeHtmlAttribute(label)}" onclick="changePublicCartQuantity(this, 0)">移除</button>
              </div>
              ${stockText}
            </div>
          `;
        })
        .join("")}
    </div>
    <div class="cart-checkout">
      <span>商品小計 <strong>$${subtotal.toLocaleString("zh-TW")}</strong></span>
      <a class="cart-primary-button" href="#checkoutDetails">填寫訂購資料</a>
    </div>
  `;
}

function getTwoPieceSelectionState(
  items = getSelectedOrderItemsFromHiddenInputs(),
) {
  let generalBoxes = 0;
  let twoPieceBoxes = 0;

  items.forEach((item) => {
    const qty = parseInt(item?.qty, 10) || 0;
    if (isTwoPieceCategory(item?.category)) {
      twoPieceBoxes += qty;
    } else {
      generalBoxes += qty;
    }
  });

  const remainder = twoPieceBoxes % 2;
  return {
    generalBoxes,
    twoPieceBoxes,
    completedGroups: Math.floor(twoPieceBoxes / 2),
    isComplete: remainder === 0,
    remainingBoxes: remainder === 0 ? 0 : 2 - remainder,
    nextGroupTarget:
      remainder === 0 ? twoPieceBoxes : twoPieceBoxes + 2 - remainder,
  };
}

function isTwoPieceSelectionComplete() {
  return getTwoPieceSelectionState().isComplete;
}

function parseOptionalInteger(value) {
  if (value === null || value === "") return null;
  const parsed = parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : null;
}

function getSelectedQuantitiesByCode() {
  const selected = {};
  document.querySelectorAll(".qty-input").forEach((input) => {
    const code = String(input.getAttribute("data-code") || "").trim();
    const qty = parseInt(input.value, 10) || 0;
    if (code && qty > 0) selected[code] = qty;
  });
  return selected;
}

function applySelectedQuantitiesByCode(selected) {
  Object.entries(selected).forEach(([code, qty]) => {
    const input = findQtyInputByDataValue("code", code, ".qty-input");
    if (!input) return;
    syncAndCalculate(input.getAttribute("data-id"), qty);
  });
}

function parseStockInsufficientError(message) {
  const prefix = "PRODUCT_STOCK_INSUFFICIENT::";
  if (!String(message || "").startsWith(prefix)) return null;

  try {
    const payload = JSON.parse(String(message).slice(prefix.length));
    return Array.isArray(payload?.items) ? payload.items : null;
  } catch (error) {
    return null;
  }
}

async function handleStockInsufficientSubmitError(message) {
  const shortageItems = parseStockInsufficientError(message);
  if (!shortageItems) return false;

  const selected = getSelectedQuantitiesByCode();
  shortageItems.forEach((item) => {
    const code = String(item?.code || "").trim();
    const available = parseOptionalInteger(item?.available);
    if (code && Number.isInteger(available)) {
      selected[code] = Math.max(0, available);
    }
  });

  await fetchPublicProductCatalog();
  renderPublicProductCatalog();
  applySelectedQuantitiesByCode(selected);

  const lines = shortageItems.map((item) => {
    const grade = String(item?.grade || item?.code || "商品").trim();
    const requested = parseOptionalInteger(item?.requested);
    const available = parseOptionalInteger(item?.available);
    if (available === 0) {
      return `${grade} 已售完，請刪除這項商品。`;
    }
    return `${grade} 目前只剩 ${available} 盒，請把數量改小後再送出。`;
  });

  alert(["庫存不足，訂單尚未送出。", ...lines].join("\n"));
  return true;
}

function renderQtyControl(product, inputClass) {
  return `
    <div class="qty-control">
      <button type="button" class="qty-btn" aria-label="減少一盒" onclick="stepQty(this, -1)">-</button>
      <input
        type="number"
        class="${escapeHtmlAttribute(inputClass)}"
        aria-label="${escapeHtmlAttribute([product.variety, product.grade, product.productSeries, "訂購盒數"].filter(Boolean).join(" "))}"
        data-id="${escapeHtmlAttribute(product.id)}"
        data-code="${escapeHtmlAttribute(product.code)}"
        data-level="${escapeHtmlAttribute(product.grade)}"
        data-variety="${escapeHtmlAttribute(product.variety)}"
        data-category="${escapeHtmlAttribute(product.category)}"
        data-shipping-profile="${escapeHtmlAttribute(product.shippingProfile || "")}"
        data-shipping-rule="${escapeHtmlAttribute(getPublicProductShippingRule(product))}"
        data-weight="${escapeHtmlAttribute(product.weight)}"
        data-count="${escapeHtmlAttribute(product.count)}"
        data-price="${escapeHtmlAttribute(product.price)}"
        data-stock="${hasFiniteStock(product) ? product.stock : ""}"
        min="0"
        value="0"
        onchange="syncAndCalculate(this.dataset.id, this.value)"
      />
      <button type="button" class="qty-btn" aria-label="增加一盒" onclick="stepQty(this, 1)">+</button>
    </div>
  `;
}

// 付款方式切換邏輯
function handlePaymentChange() {
  calculate();
}

function getCurrentShippingAddress() {
  const countySel = document.querySelector("#twzipcode_wrap .county");
  const districtSel = document.querySelector("#twzipcode_wrap .district");
  const county = countySel ? countySel.value : "";
  const district = districtSel ? districtSel.value : "";
  const detailAddrEl = document.getElementById("address_detail");
  const detailAddr = detailAddrEl ? detailAddrEl.value : "";
  return `${county}${district}${detailAddr}`;
}

function isOffshoreShippingAddress(address) {
  const text = String(address || "");
  return OFFSHORE_SHIPPING_KEYWORDS.some((keyword) => text.includes(keyword));
}

function calculateShippingFeeByAddress(shippingUnits, address) {
  if (shippingUnits <= 0) return 0;
  const fullGroups = Math.floor(shippingUnits / 3);
  const remainder = shippingUnits - fullGroups * 3;

  if (isOffshoreShippingAddress(address)) {
    const remainderFee = remainder === 0 ? 0 : remainder <= 1 ? 300 : 350;
    return fullGroups * 400 + remainderFee;
  }

  return remainder === 0 ? 0 : remainder <= 1 ? 150 : 250;
}

async function fetchShippingBatches() {
  const select = document.getElementById("requestedShippingBatchId");
  const status = document.getElementById("shippingBatchStatus");
  const retry = document.getElementById("shippingBatchRetry");
  if (!select || !status) return;

  shippingBatchesReady = false;
  select.disabled = true;
  select.innerHTML = '<option value="">批次讀取中...</option>';
  status.textContent = "正在讀取可選批次...";
  status.style.color = "";
  if (retry) retry.hidden = true;
  updateOrderSubmitAvailability();

  try {
    const requestUrl = new URL(GAS_ORDERS_API_URL);
    requestUrl.searchParams.set("action", "readShippingBatches");
    requestUrl.searchParams.set("t", String(Date.now()));
    addGasGetTraceContext(requestUrl, "customer_shipping_batches");

    const { response, payload } =
      await fetchGasJsonGetWithRetry(requestUrl);

    if (
      !response.ok ||
      payload?.ok !== true ||
      payload?.action !== "readShippingBatches" ||
      !Array.isArray(payload.batches)
    ) {
      throw new Error("SHIPPING_BATCHES_UNAVAILABLE");
    }

    if (payload.batches.length === 0) {
      select.innerHTML = '<option value="">暫無可選批次</option>';
      status.textContent = "目前暫無開放訂購批次。";
      recordOrderFunnelEvent("shipping_ready", { detail: "0" });
      return;
    }

    const batches = payload.batches.map((batch) => {
      const normalized = {
        batchId: String(batch?.batchId ?? "").trim(),
        displayLabel: String(batch?.displayLabel ?? "").trim(),
        shippingStartDate: String(batch?.shippingStartDate ?? "").trim(),
        shippingEndDate: String(batch?.shippingEndDate ?? "").trim(),
        sortOrder: batch?.sortOrder,
      };

      if (
        !normalized.batchId ||
        !normalized.displayLabel ||
        !normalized.shippingStartDate ||
        !normalized.shippingEndDate ||
        !Number.isInteger(normalized.sortOrder)
      ) {
        throw new Error("SHIPPING_BATCHES_INVALID_RESPONSE");
      }

      return normalized;
    });

    select.innerHTML = '<option value="">請選擇希望寄出批次</option>';
    batches.forEach((batch) => {
      const option = document.createElement("option");
      option.value = batch.batchId;
      option.textContent = batch.displayLabel;
      select.appendChild(option);
    });

    restoreOrderDraftShippingBatch();
    recordOrderFunnelEvent("shipping_ready", {
      detail: String(batches.length),
    });
    select.disabled = false;
    shippingBatchesReady = true;
    updateOrderSubmitAvailability();
    status.textContent = "請選擇一個希望寄出批次。";
  } catch (error) {
    recordOrderFunnelEvent("shipping_error", {
      errorCode: error?.message || "SHIPPING_BATCHES_UNAVAILABLE",
    });
    shippingBatchesReady = false;
    select.disabled = true;
    select.innerHTML = '<option value="">批次讀取失敗</option>';
    status.textContent = retry
      ? "目前無法讀取寄出批次，請重試。"
      : "目前無法讀取寄出批次，請稍後重新整理頁面。";
    status.style.color = "var(--accent-color)";
    if (retry) retry.hidden = false;
    updateOrderSubmitAvailability();
  }
}

// 數量加減按鈕
function stepQty(button, step) {
  const qtyControl = button.closest(".qty-control");
  const input = qtyControl.querySelector("input");
  let currentVal = parseInt(input.value) || 0;
  const minValue = parseInt(input.getAttribute("min"), 10);
  const safeMin = Number.isInteger(minValue) ? minValue : 0;
  currentVal += step;
  if (currentVal < safeMin) currentVal = safeMin;
  input.value = currentVal;

  // 觸發變更事件以利同步
  input.dispatchEvent(new Event("change"));
}

// 雙向同步桌機與手機版數量
function syncAndCalculate(id, val) {
  let intVal = parseInt(val) || 0;
  if (intVal > 0 && !orderFunnelProductSelected) {
    orderFunnelProductSelected = true;
    recordOrderFunnelEvent("product_selected", { detail: String(id || "") });
  }
  const product = getPublicProductById(id);
  const available = product ? getAvailableBoxesForSelection(product) : null;
  if (available !== null && intVal > available) {
    intVal = available;
    alert(`${product.grade} 此規格目前還可選 ${available} 盒（已扣除同級別其他規格的選購量）。`);
  }
  intVal = Math.max(0, intVal);
  const pcInput = findQtyInputByDataValue("id", id, ".qty-input");
  const mobileInput = findQtyInputByDataValue("id", id, ".qty-input-mobile");

  if (pcInput && parseInt(pcInput.value) !== intVal) pcInput.value = intVal;
  if (mobileInput && parseInt(mobileInput.value) !== intVal)
    mobileInput.value = intVal;

  calculate();
}

// 精準計費核心（移除 RWD 視窗判定，直接統計不跳 bug）
function calculate() {
  const pcInputs = document.querySelectorAll(".qty-input");
  let totalBoxes = 0;
  let shippingBoxes = 0;
  const shippingItems=[];
  let subTotal = 0;

  // 因為雙向同步了，直接統一計算桌機版的數值即為正確總數
  pcInputs.forEach((input) => {
    const qty = parseInt(input.value) || 0;
    const price = parseInt(input.getAttribute("data-price")) || 0;
    totalBoxes += qty;
    const rule = input.getAttribute("data-shipping-rule") || getPublicProductShippingRule({category:input.getAttribute("data-category")});
    shippingItems.push({qty,shippingRule:rule,shippingProfile:input.getAttribute("data-shipping-profile"),variety:input.getAttribute("data-variety")});
    shippingBoxes += qty * shippingRuleUnits(rule);
    subTotal += qty * price;
  });

  let shippingFee;
  try { const address=getCurrentShippingAddress();shippingFee=calculateSeasonalShipping(shippingItems,isOffshoreShippingAddress(address),units=>calculateShippingFeeByAddress(units,address),activeSeasonalShippingRates);groupShippingCalculationError=''; }
  catch(error){groupShippingCalculationError=error.message;}
  let shippingHint=document.getElementById('groupShippingError');
  if(!shippingHint){shippingHint=document.createElement('p');shippingHint.id='groupShippingError';shippingHint.setAttribute('role','alert');document.getElementById('shippingFee')?.parentElement?.append(shippingHint);}
  shippingHint.textContent=groupShippingCalculationError?groupShippingMessage(groupShippingCalculationError):'';
  shippingHint.hidden=!groupShippingCalculationError;
  if(groupShippingCalculationError){
    for(const id of ['shippingFee','grandTotal']){const el=document.getElementById(id);if(el)el.innerText='待確認';}
    if(document.getElementById('totalBoxes'))document.getElementById('totalBoxes').innerText=totalBoxes;
    if(document.getElementById('subTotal'))document.getElementById('subTotal').innerText=subTotal.toLocaleString();
    renderSelectedProductList();updateOrderSubmitAvailability();return;
  }

  // 貨到付款手續費邏輯
  let codFee = 0;
  const paymentMethodEl = document.getElementById("paymentMethod");
  const payMethod = paymentMethodEl ? paymentMethodEl.value : "轉帳匯款";
  const codRow = document.getElementById("codFeeRow");

  if (totalBoxes > 0 && payMethod === "貨到付款") {
    codFee = 30;
    if (codRow) codRow.style.display = "flex";
  } else {
    if (codRow) codRow.style.display = "none";
  }

  const grandTotal = subTotal + shippingFee + codFee;

  // 渲染畫面的統計數據
  if (document.getElementById("totalBoxes"))
    document.getElementById("totalBoxes").innerText = totalBoxes;
  if (document.getElementById("subTotal"))
    document.getElementById("subTotal").innerText = subTotal.toLocaleString();
  if (document.getElementById("shippingFee"))
    document.getElementById("shippingFee").innerText =
      shippingFee.toLocaleString();
  if (document.getElementById("codFee"))
    document.getElementById("codFee").innerText = codFee;
  if (document.getElementById("grandTotal"))
    document.getElementById("grandTotal").innerText =
      grandTotal.toLocaleString();
  renderSelectedProductList();
  updateOrderSubmitAvailability();
}

// 寄件人同收件人勾選邏輯
function toggleSameAsReceiver() {
  const isChecked = document.getElementById("sameAsReceiver").checked;
  if (isChecked) {
    isSyncing = true;
    syncSenderIfChecked();
    isSyncing = false;
  } else {
    if (document.getElementById("senderName"))
      document.getElementById("senderName").value = "";
    if (document.getElementById("senderPhone"))
      document.getElementById("senderPhone").value = "";
  }
}

function syncSenderIfChecked() {
  const isChecked = document.getElementById("sameAsReceiver").checked;
  const customerNameInput = document.getElementById("customerName"); // 修正為對齊 HTML 的 ID
  const customerPhoneInput = document.getElementById("customerPhone");

  if (isChecked && customerNameInput && customerPhoneInput) {
    const cName = customerNameInput.value.trim();
    const cPhone = customerPhoneInput.value.trim();

    if (document.getElementById("senderName"))
      document.getElementById("senderName").value = cName;
    if (document.getElementById("senderPhone"))
      document.getElementById("senderPhone").value = cPhone;
  }
}

function handleSenderInput() {
  if (!isSyncing && document.getElementById("sameAsReceiver")) {
    document.getElementById("sameAsReceiver").checked = false;
  }
}

function createPublicOrderRequestKey() {
  const randomPart =
    globalThis.crypto?.randomUUID?.().replace(/-/g, "") ||
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  return `por_${randomPart}`.slice(0, 120);
}

function buildPublicOrderPayloadSignature(data) {
  const items = Array.isArray(data?.items)
    ? data.items
        .map((item) => ({
          code: String(item?.code || "").trim(),
          qty: Number(item?.qty),
        }))
        .sort((a, b) => a.code.localeCompare(b.code) || a.qty - b.qty)
    : [];
  return JSON.stringify({
    lineUserId: String(data?.lineUserId || "").trim(),
    senderName: String(data?.senderName || "").trim(),
    senderPhone: String(data?.senderPhone || "").replace(/[^\d+]/g, ""),
    recipientName: String(data?.name || "").trim(),
    recipientPhone: String(data?.phone || "").replace(/[^\d+]/g, ""),
    address: String(data?.address || "").trim(),
    paymentMethod: String(data?.paymentMethod || "").trim(),
    requestedShippingBatchId: String(
      data?.requestedShippingBatchId || "",
    ).trim(),
    note: String(data?.note || "").trim(),
    items,
  });
}

function getPublicOrderRequestKeyForPayload(data) {
  const signature = buildPublicOrderPayloadSignature(data);
  try {
    const stored = JSON.parse(
      localStorage.getItem(PUBLIC_ORDER_REQUEST_STORAGE_KEY) || "null",
    );
    if (
      stored &&
      stored.signature === signature &&
      /^[A-Za-z0-9_-]{16,120}$/.test(String(stored.requestKey || ""))
    ) {
      return stored.requestKey;
    }
  } catch (error) {
    console.warn("無法讀取送單識別碼，將建立新的識別碼：", error);
  }

  const requestKey = createPublicOrderRequestKey();
  try {
    localStorage.setItem(
      PUBLIC_ORDER_REQUEST_STORAGE_KEY,
      JSON.stringify({ requestKey, signature, createdAt: Date.now() }),
    );
  } catch (error) {
    console.warn("無法保存送單識別碼：", error);
  }
  return requestKey;
}

function clearPublicOrderRequestKey() {
  try {
    localStorage.removeItem(PUBLIC_ORDER_REQUEST_STORAGE_KEY);
  } catch (error) {
    console.warn("無法清除送單識別碼：", error);
  }
}

function getCachedOrderDraft() {
  if (cachedOrderDraft) return cachedOrderDraft;
  try {
    const rawDraft = localStorage.getItem(ORDER_DRAFT_STORAGE_KEY);
    if (!rawDraft) return null;
    const draft = JSON.parse(rawDraft);
    const savedAt = Number(draft?.savedAt) || 0;
    if (!savedAt || Date.now() - savedAt > ORDER_DRAFT_MAX_AGE_MS) {
      localStorage.removeItem(ORDER_DRAFT_STORAGE_KEY);
      return null;
    }
    cachedOrderDraft = draft;
    return cachedOrderDraft;
  } catch (error) {
    console.warn("無法讀取訂購草稿：", error);
    return null;
  }
}

function getOrderDraftFieldValue(id) {
  return String(document.getElementById(id)?.value || "");
}

function buildOrderDraft() {
  return {
    savedAt: Date.now(),
    customerName: getOrderDraftFieldValue("customerName"),
    customerPhone: getOrderDraftFieldValue("customerPhone"),
    county: String(
      document.querySelector("#twzipcode_wrap .county")?.value || "",
    ),
    district: String(
      document.querySelector("#twzipcode_wrap .district")?.value || "",
    ),
    addressDetail: getOrderDraftFieldValue("address_detail"),
    sameAsReceiver:
      document.getElementById("sameAsReceiver")?.checked === true,
    senderName: getOrderDraftFieldValue("senderName"),
    senderPhone: getOrderDraftFieldValue("senderPhone"),
    paymentMethod: getOrderDraftFieldValue("paymentMethod"),
    requestedShippingBatchId: getOrderDraftFieldValue(
      "requestedShippingBatchId",
    ),
    note: getOrderDraftFieldValue("note"),
    productQuantities: getSelectedQuantitiesByCode(),
  };
}

function saveOrderDraft() {
  if (orderDraftRestoring) return;
  try {
    cachedOrderDraft = buildOrderDraft();
    localStorage.setItem(
      ORDER_DRAFT_STORAGE_KEY,
      JSON.stringify(cachedOrderDraft),
    );
  } catch (error) {
    console.warn("無法暫存訂購草稿：", error);
  }
}

function scheduleOrderDraftSave() {
  if (orderDraftRestoring) return;
  window.clearTimeout(orderDraftSaveTimer);
  orderDraftSaveTimer = window.setTimeout(saveOrderDraft, 250);
}

function clearOrderDraft() {
  window.clearTimeout(orderDraftSaveTimer);
  orderDraftSaveTimer = null;
  cachedOrderDraft = null;
  try {
    localStorage.removeItem(ORDER_DRAFT_STORAGE_KEY);
  } catch (error) {
    console.warn("無法清除訂購草稿：", error);
  }
}

function setOrderDraftFieldValue(id, value) {
  const element = document.getElementById(id);
  if (element && value !== undefined && value !== null) {
    element.value = String(value);
  }
}

function restoreOrderDraftAddress(draft) {
  const countySelect = document.querySelector("#twzipcode_wrap .county");
  const districtSelect = document.querySelector("#twzipcode_wrap .district");
  if (!countySelect || !districtSelect || !draft.county) return;

  countySelect.value = draft.county;
  countySelect.dispatchEvent(new Event("change", { bubbles: true }));
  window.setTimeout(() => {
    orderDraftRestoring = true;
    districtSelect.value = String(draft.district || "");
    districtSelect.dispatchEvent(new Event("change", { bubbles: true }));
    orderDraftRestoring = false;
    calculate();
  }, 0);
}

function restoreOrderDraftFields() {
  const draft = getCachedOrderDraft();
  if (!draft) return;

  orderDraftRestoring = true;
  setOrderDraftFieldValue("customerName", draft.customerName);
  setOrderDraftFieldValue("customerPhone", draft.customerPhone);
  setOrderDraftFieldValue("address_detail", draft.addressDetail);
  setOrderDraftFieldValue("senderName", draft.senderName);
  setOrderDraftFieldValue("senderPhone", draft.senderPhone);
  setOrderDraftFieldValue("paymentMethod", draft.paymentMethod);
  setOrderDraftFieldValue("note", draft.note);
  const sameAsReceiver = document.getElementById("sameAsReceiver");
  if (sameAsReceiver) sameAsReceiver.checked = draft.sameAsReceiver === true;
  restoreOrderDraftAddress(draft);
  applySelectedQuantitiesByCode(draft.productQuantities || {});
  handlePaymentChange();
  calculate();
  orderDraftRestoring = false;
}

function restoreOrderDraftShippingBatch() {
  const draft = getCachedOrderDraft();
  const select = document.getElementById("requestedShippingBatchId");
  const batchId = String(draft?.requestedShippingBatchId || "");
  if (
    !select ||
    !batchId ||
    ![...select.options].some((option) => option.value === batchId)
  ) {
    return;
  }
  orderDraftRestoring = true;
  select.value = batchId;
  orderDraftRestoring = false;
}

// 送出訂單給 GAS 後端
async function submitOrder(e) {
  if (e) e.preventDefault();
  if (pendingLineFriendOrder || lineFriendActionInProgress) return;
  return runOrderSubmission();
}

async function runOrderSubmission() {
  if (activeOrderSubmission || orderSubmitInProgress) return;
  const form = document.getElementById("orderForm");
  if (form && !form.reportValidity()) return;
  if (publicProductCatalogState !== "ready") {
    alert("商品資料尚未載入完成，請稍後再試。");
    return;
  }
  const attempt = { cancelled: false };
  activeOrderSubmission = attempt;
  updateOrderSubmitAvailability();
  try {
    // Flush the debounced draft before opening LINE or a login redirect.
    saveOrderDraft();
    await performOrderSubmission(attempt);
  } finally {
    if (activeOrderSubmission === attempt) activeOrderSubmission = null;
    updateOrderSubmitAvailability();
  }
}

async function performOrderSubmission(attempt) {
  calculate();
  if(groupShippingCalculationError){alert(groupShippingMessage(groupShippingCalculationError));return;}
  recordOrderFunnelEvent("submit_clicked");

  const isDesktopPairing =
    Boolean(desktopPairingToken) || lineFriendshipState === "pairing";
  if (isDesktopPairing) {
    if (lineFriendshipState !== "friend") {
      recordOrderFunnelEvent("validation_blocked", {
        detail: "desktop_pairing_required",
      });
      alert("請先用手機 LINE 掃描頁面上方的 QR Code 完成連結。");
      document.getElementById("linePairingPanel")?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
      return;
    }
  } else if (lineFriendshipState !== "friend") {
    const isFriend = await checkLineOfficialAccountFriendship({ showGate: false });
    if (attempt.cancelled) return;
    if (!isFriend) {
      pendingLineFriendOrder = attempt;
      recordOrderFunnelEvent("validation_blocked", {
        detail: "line_friendship_required",
      });
      showLineFriendGate(lineFriendshipState === "error"
        ? "目前無法確認好友狀態，訂單尚未送出。請按「重新確認好友狀態」。"
        : `為了接收訂單與出貨通知，請確認加入${ORDER_SYSTEM_CONFIG.brandName}官方 LINE。`,
        { allowRecheck: lineFriendshipState === "error" });
      return;
    }
  }

  let lineIdToken =
    typeof liff !== "undefined" && typeof liff.getIDToken === "function"
      ? liff.getIDToken()
      : "";
  let lineAccessToken =
    typeof liff !== "undefined" && typeof liff.getAccessToken === "function"
      ? liff.getAccessToken()
      : "";

  // 點送出時若 LIFF 還沒就緒，主動等它完成並重取憑證。
  if (!isDesktopPairing && !lineIdToken && !lineAccessToken) {
    try {
      await initializeLineIdentity();
    } catch (error) {
      console.error("送單前 LINE 身分確認失敗:", error);
    }

    lineIdToken =
      typeof liff !== "undefined" && typeof liff.getIDToken === "function"
        ? liff.getIDToken()
        : "";
    lineAccessToken =
      typeof liff !== "undefined" && typeof liff.getAccessToken === "function"
        ? liff.getAccessToken()
        : "";
  }

  if (!isDesktopPairing && !lineIdToken && !lineAccessToken) {
    recordOrderFunnelEvent("validation_blocked", {
      detail: "line_identity_missing",
    });
    alert("錯誤：尚未成功取得 LINE 身分驗證，請重新開啟訂購頁後再送出。");
    return;
  }

  // 若 profile 請求失敗，後端仍會從已驗證 token 安全取得 UID。
  const lineUserId =
    document.getElementById("lineUserIdInput").value || currentUserId;

  const total = document.getElementById("grandTotal").innerText;
  const boxes = document.getElementById("totalBoxes").innerText;
  const shipping = document.getElementById("shippingFee").innerText;

  if (total === "0" || boxes === "0") {
    recordOrderFunnelEvent("validation_blocked", {
      detail: "product_required",
    });
    alert("請至少選擇一盒商品！");
    return;
  }

  // 抓取地址元件值
  const countySel = document.querySelector("#twzipcode_wrap .county");
  const districtSel = document.querySelector("#twzipcode_wrap .district");
  const county = countySel ? countySel.value : "";
  const district = districtSel ? districtSel.value : "";
  const detailAddrEl = document.getElementById("address_detail");
  const detailAddr = detailAddrEl ? detailAddrEl.value : "";

  // 抓取各欄位（此處已全面校正對齊 HTML 欄位識別碼）
  const senderName = document.getElementById("senderName")
    ? document.getElementById("senderName").value
    : "";
  const senderPhone = document.getElementById("senderPhone")
    ? document.getElementById("senderPhone").value
    : "";
  const receiverName = document.getElementById("customerName")
    ? document.getElementById("customerName").value
    : "";
  const receiverPhone = document.getElementById("customerPhone")
    ? document.getElementById("customerPhone").value
    : "";
  const paymentMethod = document.getElementById("paymentMethod")
    ? document.getElementById("paymentMethod").value
    : "轉帳匯款";
  const requestedShippingBatchId = document.getElementById(
    "requestedShippingBatchId",
  )
    ? document.getElementById("requestedShippingBatchId").value.trim()
    : "";
  const noteEl = document.getElementById("note");
  const note = noteEl ? noteEl.value : "";

  if (
    !senderName ||
    !senderPhone ||
    !receiverName ||
    !receiverPhone ||
    !county ||
    !district ||
    !detailAddr
  ) {
    recordOrderFunnelEvent("validation_blocked", {
      detail: "required_fields_missing",
    });
    alert("請完整填寫收件資訊、完整宅配地址與寄件人資訊！");
    return;
  }

  if (!shippingBatchesReady) {
    recordOrderFunnelEvent("validation_blocked", {
      detail: "shipping_not_ready",
    });
    alert("寄出批次尚未載入完成，請稍後再試。");
    return;
  }

  if (!requestedShippingBatchId) {
    recordOrderFunnelEvent("validation_blocked", {
      detail: "shipping_batch_required",
    });
    alert("請選擇希望寄出批次！");
    return;
  }

  const fullAddress = `${county}${district}${detailAddr}`;
  const orderItems = [];
  let twoPieceBoxes = 0;

  // 統一抓取桌機版輸入框撈取選購明細即可（因為數值已同步）
  document.querySelectorAll(".qty-input").forEach((input) => {
    const qty = parseInt(input.value) || 0;
    if (qty > 0) {
      if (isTwoPieceCategory(input.getAttribute("data-category"))) {
        twoPieceBoxes += qty;
      }
      orderItems.push({
        code: input.getAttribute("data-code"),
        level: input.getAttribute("data-level"),
        variety: input.getAttribute("data-variety"),
        category: input.getAttribute("data-category"),
        weight: input.getAttribute("data-weight"),
        price: input.getAttribute("data-price"),
        qty: qty,
      });
    }
  });

  if (twoPieceBoxes > 0 && twoPieceBoxes % 2 !== 0) {
    const remainingBoxes = 2 - (twoPieceBoxes % 2);
    const nextGroupTarget = twoPieceBoxes + remainingBoxes;
    recordOrderFunnelEvent("validation_blocked", {
      detail: "two_piece_incomplete_group",
    });
    alert(
      `兩粒禮盒已選 ${twoPieceBoxes}／${nextGroupTarget} 盒，請再選購 ${remainingBoxes} 盒兩粒禮盒，完成一組後即可送出訂單。`,
    );
    return;
  }

  const codFeeSaved = paymentMethod === "貨到付款" ? "30" : "0";
  // 封裝要傳給 GAS 的完美 JSON 結構
  const data = {
    lineUserId: lineUserId,
    linePairingToken: isDesktopPairing ? desktopPairingToken : "",
    idToken: lineIdToken,
    accessToken: lineAccessToken,
    lineDisplayName: currentUserDisplayName,
    senderName: senderName,
    senderPhone: senderPhone,
    name: receiverName,
    phone: receiverPhone,
    address: fullAddress,
    paymentMethod: paymentMethod,
    requestedShippingBatchId: requestedShippingBatchId,
    note: note,
    shippingFee: shipping,
    codFee: codFeeSaved,
    total: total,
    boxes: boxes,
    items: orderItems,
  };
  data.requestKey = getPublicOrderRequestKeyForPayload(data);

  const btn =
    document.getElementById("submitBtn") ||
    document.querySelector(".submit-btn");
  const originalBtnText = btn ? btn.innerText : "送出訂單";

  orderSubmitInProgress = true;
  if (btn) {
    btn.innerText = "正在送出訂單...";
  }
  updateOrderSubmitAvailability();

  try {
    const myGasUrl = GAS_ORDERS_API_URL;
    const noCacheUrl =
      myGasUrl +
      (myGasUrl.includes("?") ? "&" : "?") +
      "t=" +
      new Date().getTime();

    const response = await fetch(noCacheUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8",
      },
      body: JSON.stringify(data),
    });
    const result = await response.json();

    if (
      !response.ok ||
      result?.status !== "success" ||
      String(result?.requestedShippingBatchId ?? "").trim() !==
        requestedShippingBatchId ||
      !String(result?.requestedShippingBatchLabel ?? "").trim()
    ) {
      throw new Error(result?.message || "ORDER_SUBMIT_FAILED");
    }

    data.requestedShippingBatchId = String(
      result.requestedShippingBatchId,
    ).trim();
    data.requestedShippingBatchLabel = String(
      result.requestedShippingBatchLabel,
    ).trim();
    data.orderNo = String(result.orderNo || "").trim();
    myOrdersLoaded = false;
    recordOrderFunnelEvent("submit_success", {
      detail: result?.deduped === true
        ? "duplicate_request_recovered"
        : data.orderNo
          ? "order_created"
          : "success_without_order_no",
    });
    clearPublicOrderRequestKey();
    clearOrderDraft();

    // 渲染成功區塊資訊（如果 HTML 有對應元素的話）
    if (document.getElementById("successName"))
      document.getElementById("successName").innerText = data.senderName;
    if (document.getElementById("successBoxes"))
      document.getElementById("successBoxes").innerText = data.boxes;
    if (document.getElementById("successTotal"))
      document.getElementById("successTotal").innerText = data.total;
    if (document.getElementById("successPayment"))
      document.getElementById("successPayment").innerText = data.paymentMethod;
    const successBlock = document.getElementById("successBlock");
    if (successBlock) {
      let batchSummary = document.getElementById("successShippingBatch");
      if (!batchSummary) {
        batchSummary = document.createElement("p");
        batchSummary.id = "successShippingBatch";
        const paymentBox = successBlock.querySelector(
          ".payment-instruction-box",
        );
        successBlock.insertBefore(batchSummary, paymentBox || null);
      }
      batchSummary.textContent =
        "希望寄出批次：" + data.requestedShippingBatchLabel;
    }
    if (document.getElementById("successReceiverName"))
      document.getElementById("successReceiverName").innerText = data.name;

    if (document.getElementById("successReceiverPhone"))
      document.getElementById("successReceiverPhone").innerText = data.phone;

    if (document.getElementById("successReceiverAddress"))
      document.getElementById("successReceiverAddress").innerText =
        data.address;

    const transferAlert = document.getElementById("transferAlertBlock");
    const codAlert = document.getElementById("codAlertBlock");
    if (data.paymentMethod === "貨到付款") {
      if (transferAlert) transferAlert.style.display = "none";
      if (codAlert) codAlert.style.display = "block";
    } else {
      if (transferAlert) transferAlert.style.display = "block";
      if (codAlert) codAlert.style.display = "none";
    }

    const {
      lineUserId: _lineUserId,
      idToken: _idToken,
      accessToken: _accessToken,
      ...historyOrder
    } = data;
    orderHistoryList.push(historyOrder);
    renderHistoryList();

    if (document.getElementById("successBlock")) {
      document.getElementById("successBlock").style.display = "block";

      if (orderHistoryList.length >= 2) {
        document
          .getElementById("historySection")
          ?.scrollIntoView({ behavior: "smooth" });
      } else {
        document
          .getElementById("successBlock")
          ?.scrollIntoView({ behavior: "smooth" });
      }
    }
    if (btn) btn.innerText = "訂單已成功送出！";

    // 如果想要讓使用者送完單自動關閉 LIFF 視窗，可以在這裡解開註解：
    // setTimeout(() => { liff.closeWindow(); }, 2000);
  } catch (error) {
    console.error(error);
    const message = String(error?.message || "").trim();
    recordOrderFunnelEvent("submit_error", {
      errorCode: message || "ORDER_SUBMIT_FAILED",
    });
    const friendlyMessages = {
      LINE_ID_TOKEN_MISSING:
        "LINE 身分驗證缺少 idToken，請確認前台 app.js 已更新，並重新開啟 LINE 訂購頁。",
      LINE_ID_TOKEN_VERIFY_FAILED:
        "LINE 身分驗證失敗，請重新開啟 LINE 訂購頁後再試。",
      LINE_ACCESS_TOKEN_MISSING:
        "LINE 身分驗證缺少 access token，請重新開啟 LINE 訂購頁後再試。",
      LINE_ACCESS_TOKEN_VERIFY_FAILED:
        "LINE access token 驗證失敗，請重新開啟 LINE 訂購頁後再試。",
      LINE_UID_MISMATCH: "LINE 身分資料不一致，請重新開啟 LINE 訂購頁後再試。",
      LINE_PAIRING_REQUIRED: "請先掃描頁面上方的 QR Code 完成 LINE 綁定。",
      LINE_PAIRING_EXPIRED: "LINE 綁定已逾時，請重新整理頁面後再掃描一次。",
      PUBLIC_ORDER_REQUIRED_FIELDS: "訂購資料未填完整，請檢查必填欄位。",
      PUBLIC_ORDER_PHONE_INVALID: "電話格式不正確，請重新確認電話號碼。",
      PUBLIC_ORDER_REQUEST_KEY_INVALID:
        "送單識別碼失效，請重新整理頁面後再試。",
      PUBLIC_ORDER_REQUEST_KEY_CONFLICT:
        "這次內容與先前送單不同，為避免重複訂單，請重新整理後確認「我的訂單」再建立新單。",
      PUBLIC_ORDER_INDETERMINATE:
        "上一筆訂單仍在確認中，請先到「我的訂單」查核，暫時不要再次送出。",
      ORDER_AMOUNT_MISMATCH: "訂單金額驗證失敗，請重新整理頁面後再送出。",
      GROUP_SHIPPING_NOT_CONFIGURED: "商品運費尚未設定完整，請聯絡農園確認。",
      GROUP_OFFSHORE_NOT_CONFIGURED: "商品離島運費尚未設定，請聯絡農園確認。",
      SHIPPING_GROUP_MIX_NOT_SUPPORTED: "請保留同一商品群組後再送出。",
      GROUP_SHIPPING_REFRESH_REQUIRED: "運費規則已更新，請重新整理商品後再送出。",
      ORDER_SHIPPING_FEE_MISMATCH: "運費驗證失敗，請重新整理頁面後再送出。",
      ORDER_BOXES_MISMATCH: "盒數驗證失敗，請重新整理頁面後再送出。",
      PRODUCT_CATALOG_NOT_FOUND:
        "商品資料暫時無法讀取，請稍後再試，或聯絡小幫手確認後台設定。",
    };
    if (btn) btn.innerText = originalBtnText;
    orderSubmitInProgress = false;
    updateOrderSubmitAvailability();

    if (message === "LINE_OFFICIAL_ACCOUNT_FRIEND_REQUIRED") {
      lineFriendshipState = "not_friend";
      pendingLineFriendOrder = attempt;
      saveOrderDraft();
      showLineFriendGate(
        `訂單尚未送出，請確認加入${ORDER_SYSTEM_CONFIG.brandName}官方 LINE，以接收訂單與出貨通知。`,
      );
      return;
    }

    if (await handleStockInsufficientSubmitError(message)) {
      return;
    }

    alert(friendlyMessages[message] || `訂單送出失敗，請稍後再試\n${message}`);
  }
}

// 重設下一單的表單內容
function resetFormForNext() {
  if (activeOrderSubmission || lineFriendActionInProgress) return;
  cancelPendingLineFriendOrder();
  clearPublicOrderRequestKey();
  clearOrderDraft();
  const orderForm = document.getElementById("orderForm");
  if (orderForm) orderForm.reset();
  if (citySelector) citySelector.reset();

  document
    .querySelectorAll(".qty-input, .qty-input-mobile")
    .forEach((input) => (input.value = 0));

  const currentUid =
    document.getElementById("lineUserIdInput").value || currentUserId;
  handlePaymentChange();

  if (document.getElementById("lineUserIdInput")) {
    document.getElementById("lineUserIdInput").value = currentUid;
  }

  const btn =
    document.getElementById("submitBtn") ||
    document.querySelector(".submit-btn");
  if (btn) {
    btn.innerText = "送出訂單";
    orderSubmitInProgress = false;
    updateOrderSubmitAvailability();
  }

  if (document.getElementById("successBlock"))
    document.getElementById("successBlock").style.display = "none";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeHtmlAttribute(value) {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

function findQtyInputByDataValue(dataKey, value, selector) {
  const expected = String(value ?? "");
  return [...document.querySelectorAll(selector)].find(
    (input) => String(input.dataset?.[dataKey] ?? "") === expected,
  );
}

// 歷史多單列表渲染（連單功能）
function renderHistoryList() {
  const container = document.getElementById("historyContainer");
  if (!container) return;
  container.innerHTML = "";

  orderHistoryList.forEach((order, index) => {
    const itemDetailsArray = (order.items || []).map((item) => {
      const itemSubtotal = parseInt(item.price) * parseInt(item.qty);
      return `${escapeHtml(item.level)} (單價$${parseInt(item.price).toLocaleString()} × ${escapeHtml(item.qty)}盒 = $${itemSubtotal.toLocaleString()})`;
    });
    const itemDetailsText = itemDetailsArray.join("<br>     ");

    const shippingFee = String(order.shippingFee ?? "");
    const isFreeShipping = parseInt(shippingFee.replace(/,/g, "")) === 0;
    const shippingText = isFreeShipping
      ? `<span style="color: var(--primary-color); font-weight: bold;">免運費 (0元)</span>`
      : `$ ${escapeHtml(shippingFee)} 元`;

    const codFeeText =
      order.codFee === "30"
        ? `<div class="history-item-row"><span class="history-item-label">物流手續費：</span><span style="color:var(--accent-color);">$ 30 元</span></div>`
        : "";

    const noteHtml = order.note
      ? `<div class="history-item-row"><span class="history-item-label">備註說明：</span><span style="color: var(--accent-color); font-weight: bold;">${escapeHtml(order.note)}</span></div>`
      : "";

    const cardHtml = `
  <div class="history-card" style="
    border: 1px solid #EDEAE1;
    padding: 15px;
    border-radius: 12px;
    margin-bottom: 15px;
    background: #F8F6F1;
  ">

    <div class="history-card-header" style="
      border-bottom: 1px dashed #EDEAE1;
      padding-bottom:8px;
      margin-bottom:8px;
      font-weight:bold;
    "><div style="
    display:flex;
    justify-content:space-between;
    align-items:center;
    margin-bottom:8px;
  ">
    <span style="font-weight:bold;">
      ✓ 訂單 ${index + 1}
    </span>

    <span style="
      color: var(--accent-color);
      font-weight:bold;
      font-size:1.8rem;
    ">
      $ ${escapeHtml(order.total)}
    </span>
  </div>

 <div style="
  display:flex;
  align-items:flex-start;
  gap:6px;
  margin-bottom:4px;
">
  <span style="
    color:var(--text-muted);
    flex-shrink:0;
  ">
    收件人｜
  </span>
  <span>${escapeHtml(order.name)}</span>
</div>

<div style="
  display:flex;
  align-items:flex-start;
  gap:6px;
  margin-bottom:4px;
">
  <span style="
    color:var(--text-muted);
    flex-shrink:0;
  ">
    聯絡電話｜
  </span>
  <span>${escapeHtml(order.phone)}</span>
</div>

<div style="
  display:flex;
  align-items:flex-start;
  gap:6px;
">
  <span style="
    color:var(--text-muted);
    flex-shrink:0;
  ">
    配送地址｜
  </span>
  <span style="
    flex:1;
    word-break:break-word;
  ">
    ${escapeHtml(order.address)}
  </span>
</div>
  </div>
    
              <div style="padding: 5px 0; font-size: 0.95em; line-height: 1.6;">
                <div class="history-item-row">
                  <span class="history-item-label" style="color:var(--text-muted);">品項明細：</span><span>${itemDetailsText}</span>
                </div>
                <div class="history-item-row">
                  <span class="history-item-label" style="color:var(--text-muted);">黑貓運費：</span><span>${shippingText}</span>
                </div>
                ${codFeeText}
           
                ${
                  order.requestedShippingBatchLabel
                    ? `<div class="history-item-row"><span class="history-item-label" style="color:var(--text-muted);">希望寄出批次：</span><span style="font-weight:bold;">${escapeHtml(order.requestedShippingBatchLabel)}</span></div>`
                    : `<div class="history-item-row"><span class="history-item-label" style="color:var(--text-muted);">預訂出貨日：</span><span style="font-weight:bold;">${escapeHtml(order.shippingDate || "")}</span></div>`
                }
                <div class="history-item-row" style="border-top: 1px solid #F5F2EC; margin-top: 6px; padding-top: 6px;">
                  <span class="history-item-label" style="color:var(--text-muted);">寄件人姓名：</span><span>${escapeHtml(order.senderName)}</span>
                </div>
                <div class="history-item-row" style="background-color: var(--secondary-color); padding: 8px 12px; border-radius: 8px; margin-top: 10px;">
                  <span class="history-item-label" style="color: var(--primary-color); font-weight: bold;">付款狀態：</span>
                  <span style="color: var(--primary-color); font-weight: bold;">${escapeHtml(order.paymentMethod)}（後台處理中）</span>
                </div>
                ${noteHtml}
              </div>
            </div>
          `;
    container.insertAdjacentHTML("beforeend", cardHtml);
  });

  const historySection = document.getElementById("historySection");
  if (historySection) {
    historySection.style.display =
      orderHistoryList.length >= 1 ? "block" : "none";
  }
}

// Presentation and receipt metadata never replace the on-disk inventory identity.
function catalogProjection_(p) {
  const citrus = p.variety === '日本蜜柑' || p.variety === '火燒柑' || p.shippingProfile === 'mikan'
  const pear = p.variety === '牛奶梨' || p.variety === '蔗香梨' || ['pear','legacyPear'].includes(p.shippingProfile)
  const attached = p.variety === '香茅系列' || p.shippingRule==='with_main'
  const series = String(p.productSeries || '').trim()
  const spec = pear ? p.category : attached ? (/300ml$/i.test(p.grade) ? '300ml' : '') : p.count
  let style = series
  if(citrus){
    if(series === '五斤' && spec === '5斤') style='禮盒版'
    if(series === 'Ｑ版五斤' && spec === '5斤' || series === 'Ｑ版') style='Q版'
    if(style === spec) style=''
  }
  if(attached && series === '香茅皂12塊贈露噴霧一瓶') style='12塊贈純露噴霧一瓶'
  if(attached && series === '單瓶' && spec==='300ml')style=''
  const base=attached ? String(p.grade).replace(/ 300ml$/i,'') : p.variety
  let label=citrus || attached ? [[base,spec].filter(Boolean).join(' '),style].filter(Boolean).join('｜') : ''
  let unit=attached && ['六瓶組','香茅皂12塊贈露噴霧一瓶'].includes(series) ? '組' : attached && series==='單瓶' ? '瓶' : '盒'
  const groupOptions=p.catalogGroupOptions
  if(groupOptions?.fields){
    const fields=groupOptions.fields
    const bits=[fields.group?p.variety:'',fields.name&&!citrus&&!pear?(attached?base:p.grade):'',
      fields.grade?p.grade:'',fields.package&&spec!=='一般禮盒'?spec:'',
      fields.variants!=='hide'?style:'',fields.count&&pear?p.count:'']
    label=Array.from(new Set(bits.filter(Boolean))).join('｜')||label
    if(!attached)unit=groupOptions.unit||unit
  }
  const custom=p.catalogDisplay
  const baseView={label,unit,spec,style,fruitCount:pear ? parseInt(p.count,10) : null}
  if(custom && custom.id===p.id && custom.code===p.code)return {...baseView,label:custom.label,unit:custom.unit,spec:custom.spec}
  return baseView
}
