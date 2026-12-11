// Seasonal rates change the charge. Existing product rules still determine packing units.
function defaultSeasonalShippingRates() {
  return {
    pear: { main: [150, 250, 0], island: [300, 350, 400] },
    mikan: { main: [150, 200, 250, 0], island: [300, 350, 350, 400] },
  };
}

function normalizeSeasonalShippingRates(input) {
  const defaults = defaultSeasonalShippingRates();
  const rates = {};
  for (const profile of Object.keys(defaults)) {
    rates[profile] = {};
    for (const region of ["main", "island"]) {
      const values = input?.[profile]?.[region];
      if (!Array.isArray(values) || values.length !== defaults[profile][region].length ||
          !values.every(value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000) ||
          (region === "main" && values[values.length - 1] !== 0)) {
        throw new Error("SEASONAL_SHIPPING_INVALID");
      }
      rates[profile][region] = values.slice();
    }
  }
  return rates;
}

function getSeasonalShippingProfile(variety) {
  if (variety === "牛奶梨") return "pear";
  if (variety === "日本蜜柑" || variety === "火燒柑") return "mikan";
  return "";
}

function shippingRuleUnits(rule) {
  if (rule === "full_1") return 3;
  return rule === "half_6" ? 0.5 : 1;
}

function calculateSeasonalShipping(items, offshore, legacyCalculate, rates) {
  const selected = items.filter(item => item.qty > 0);
  const profile = (selected[0]?.shippingProfile || getSeasonalShippingProfile(selected[0]?.variety));
  if (!rates?.[profile] || selected.some(item =>
    (item.shippingProfile || getSeasonalShippingProfile(item.variety)) !== profile ||
    !["standard_3", "half_6", "full_1"].includes(item.shippingRule))) {
    return calculateGroupShipping(items, offshore, legacyCalculate);
  }

  const units = selected.reduce((sum, item) =>
    sum + item.qty * shippingRuleUnits(item.shippingRule) * 2, 0);
  const full = Math.floor(units / 6);
  const remainder = units % 6;
  const fees = rates[profile][offshore ? "island" : "main"];
  const tier = profile === "mikan" ? Math.floor((remainder - 1) / 2) : remainder > 2 ? 1 : 0;
  return full * fees[fees.length - 1] + (remainder ? fees[tier] : 0);
}
