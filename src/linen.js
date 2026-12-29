// リネン発注案（ゆーかさん宛て）
// 火・金 9:00（祝日なら前の平日）に、Beds24の予約と在庫シートから発注数を計算し、SORAに案を出す。
// ［ゆーかさんに送る］でLINEの共有画面を開き、同時に発注を記録する。9:20までに送られていなければ再通知。
//
// 在庫の考え方
//   静岡（nel.）  : 施設内に納品。在庫シートへの加算は「納品日の翌日」（GASのsaveOrderに翌日の日付で登録）
//   富士宮       : 物置小屋に納品 → スタッフが各施設へ運んで「補充」したときに在庫シートへ加算。
//                  発注〜補充までの分は KV の「小屋」に物件別で持ち、計算では在庫として数える。
//                  HARUの「補充」で小屋から差し引く（inventory.js から shedTake を呼ぶ）。
import { BEDS24_PROPERTIES, getToken, getBookings } from "./beds24.js";
import { sora, haru } from "./line.js";

export const ITEMS = ["シングルシーツ", "シングルカバー", "ダブルシーツ", "ダブルカバー", "枕カバー", "バスタオル", "フェイスタオル", "バスマット"];
const UNIT = { "シングルシーツ": 10, "シングルカバー": 10, "ダブルシーツ": 10, "ダブルカバー": 10, "枕カバー": 20, "バスタオル": 20, "フェイスタオル": 20, "バスマット": 10 };

// 物件設定。par＝常備数（清掃2.5〜3回分。ストックスペースの都合で少なめ。枕カバーは場所を取らないので多め。2026-11-17）。bed＝ベッド台数と枕の数え方（使用数は bedUse で人数から計算し、スタッフの「リネン使用数」で検証して調整）。タオルは人数×泊数
export const FAC = {
  "サクヤ": {
    label: "サクヤ", area: "富士宮",
    par: { "シングルシーツ": 15, "シングルカバー": 15, "ダブルシーツ": 7, "ダブルカバー": 7, "枕カバー": 40, "バスタオル": 40, "フェイスタオル": 40, "バスマット": 4 },
    bed: { single: 6, double: 2, pillowPerSingle: 1, pillowPerDouble: 2, coverPerPillow: 1, maxPillowCover: 10 },
    mat: () => 1
  },
  "桜ハウス": {
    label: "桜ハウス", area: "富士宮",
    par: { "シングルシーツ": 10, "シングルカバー": 10, "ダブルシーツ": 7, "ダブルカバー": 7, "枕カバー": 40, "バスタオル": 30, "フェイスタオル": 30, "バスマット": 4 },
    bed: { single: 4, double: 2, pillowPerSingle: 1, pillowPerDouble: 1, coverPerPillow: 2, maxPillowCover: 12 },
    mat: () => 1
  },
  "nel.shizuoka": {
    label: "nel.", area: "静岡",
    par: { "シングルシーツ": 25, "シングルカバー": 25, "枕カバー": 40, "バスタオル": 40, "フェイスタオル": 40, "バスマット": 8 }, // 急な予約（連泊）で納品できない日に備えて多め（2026-11-17）
    // 実績 3名→シーツ4・枕カバー8（2026-11-10）
    bed: { single: 7, double: 0, pillowPerSingle: 1, pillowPerDouble: 0, coverPerPillow: 2, maxPillowCover: 14 },
    mat: nights => (nights >= 4 ? 3 : nights >= 2 ? 2 : 1) // 連泊は2〜3枚
  }
};
/**
 * ベッドまわりの使用数。
 * ダブルがある物件（サクヤ・桜ハウス）：ダブルを先に2人1台で使い、残りをシングル。予備のベッドは数えない
 *   （11/24 実績：5名→S1・W2、10名→S6・W2、4名→W2 など。11/17の「ダブル1人1台」の見立てとは逆だった）
 * シングルだけの物件（nel.）：人数＋1人分（実績とほぼ一致）
 * 実際との差は、スタッフの「使った枚数」の報告から出す補正係数で吸収する（usageFactors）。
 */
function bedUse(b, n) {
  let s, d;
  if (b.double) { d = Math.min(b.double, Math.ceil(n / 2)); s = Math.min(b.single, Math.max(0, n - d * 2)); }
  else { d = 0; s = Math.min(b.single, n + 1); }
  const pc = Math.min(b.maxPillowCover, (s * b.pillowPerSingle + d * b.pillowPerDouble) * b.coverPerPillow);
  const u = { "シングルシーツ": s, "シングルカバー": s, "枕カバー": pc };
  if (b.double) { u["ダブルシーツ"] = d; u["ダブルカバー"] = d; }
  return u;
}
const AREAS = { "富士宮": ["サクヤ", "桜ハウス"], "静岡": ["nel.shizuoka"] };
const DELIVERY_DOW = { "富士宮": [3, 6], "静岡": [1, 4] };       // 水・土 ／ 月・木
const ORDER_DOW = { 2: { "富士宮": 1, "静岡": 2 }, 5: { "富士宮": 1, "静岡": 3 } }; // 火→水・木、金→土・月（発注予定日からの日数）
const REMIND_AT = "09:20";
const DIP_MAX = 0, DIP_REPEAT = 0; // 常備数は少なめなので、次の納品時点でも割り込ませない（2026-11-17）
const BASE_URL = env => env.PUBLIC_URL || "https://bantou.goichiros516.workers.dev";

// ---- 日付（"YYYY-MM-DD" 文字列で扱う） ----
const toD = s => new Date(s + "T00:00:00Z");
const ymd = d => d.toISOString().slice(0, 10);
const add = (s, n) => { const d = toD(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const dow = s => toD(s).getUTCDay();
const md = s => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
const DOWJ = ["日", "月", "火", "水", "木", "金", "土"];
const mdw = s => `${md(s)}（${DOWJ[dow(s)]}）`;
export const todayJST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const hmJST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16);

async function holidays(env) {
  const k = "linen:holidays";
  const c = env.KV && await env.KV.get(k, "json");
  if (c) return c;
  try {
    const r = await fetch("https://holidays-jp.github.io/api/v1/date.json");
    const h = r.ok ? await r.json() : {};
    if (env.KV && r.ok) await env.KV.put(k, JSON.stringify(h), { expirationTtl: 86400 });
    return h;
  } catch { return {}; }
}
const isOff = (s, hol) => dow(s) === 0 || dow(s) === 6 || Object.prototype.hasOwnProperty.call(hol, s);

/** 今日が発注日なら、本来の発注予定日（火 or 金）を返す。祝日なら前の平日に前倒し */
export async function orderNominalFor(env, today = todayJST()) {
  const hol = await holidays(env);
  for (let i = 0; i <= 7; i++) {
    const t = add(today, i);
    if (!ORDER_DOW[dow(t)]) continue;
    let eff = t;
    while (isOff(eff, hol)) eff = add(eff, -1);
    if (eff === today) return t;
  }
  return null;
}
// リネン業者の休業（この期間の納品はない）。ゆーかさんの連絡に合わせて追加する
//   2026年末年始：静岡（昭和町）12/28まで・1/4から、富士宮 12/30まで・1/6から
const VENDOR_OFF = { "富士宮": [["2026-12-31", "2027-01-05"]], "静岡": [["2026-12-29", "2027-01-03"]] };
// 一時的な常備数の上乗せ（緊急時に備えて多めに持つ期間）。納品日がこの期間に入る発注に効く
//   2026年末年始：タオル中心に多め（オーナー指示 12/29）。静岡の1/7は通常の常備数でよい → 1/6納品分まで
const PAR_BOOST = [{ from: "2026-12-30", to: "2027-01-06", add: { "バスタオル": 20, "フェイスタオル": 20, "シングルシーツ": 5, "シングルカバー": 5, "ダブルシーツ": 2, "ダブルカバー": 2, "枕カバー": 10, "バスマット": 2 }, label: "年末年始" }];
const parBoost = (d) => PAR_BOOST.find(b => d >= b.from && d <= b.to);
const vendorOff = (area, d) => (VENDOR_OFF[area] || []).some(([a, b]) => d >= a && d <= b);
const nextDelivery = (area, after) => { for (let i = 1; i <= 21; i++) { const s = add(after, i); if (DELIVERY_DOW[area].includes(dow(s)) && !vendorOff(area, s)) return s; } };

// ---- 予約 → 清掃ごとの使用数 ----
function usage(f, n, nights) {
  const cfg = FAC[f], u = {};
  for (const it of ITEMS) u[it] = 0;
  for (const [it, q] of Object.entries(bedUse(cfg.bed, n))) u[it] = q;
  u["バスタオル"] = n * nights;
  u["フェイスタオル"] = n * nights;
  u["バスマット"] = cfg.mat(nights);
  return u;
}
const guestsOf = b => (b.numAdult || 0) + (b.numChild || 0);
const nightsOf = b => Math.max(1, Math.round((toD(b.departure) - toD(b.arrival)) / 86400e3));

/**
 * date の清掃で次のゲスト用にセットする人数・泊数（朝の清掃通知と同じ決め方）
 *   当日か翌日に到着がある → その予約の人数・泊数
 *   それより先 → 「定員×1泊」と「次の予約の人数×泊数」の大きい方
 *   次の予約なし → 定員×1泊
 */
export function setupFor(f, bookings, date) {
  const max = BEDS24_PROPERTIES[f]?.maxGuests || 1;
  const next = bookings.filter(b => b.arrival >= date).sort((a, c) => a.arrival.localeCompare(c.arrival))[0];
  if (!next) return { n: max, k: 1, arrival: null, full: true };
  const nn = Math.min(max, guestsOf(next) || max), nk = nightsOf(next);
  if (next.arrival <= add(date, 1)) return { n: nn, k: nk, arrival: next.arrival, full: false };
  return max * 1 >= nn * nk ? { n: max, k: 1, arrival: next.arrival, full: true, nextN: nn, nextK: nk } : { n: nn, k: nk, arrival: next.arrival, full: false };
}
/** 清掃（＝出発日）ごとに使う数。次のゲスト用にセットする数で見る */
/** 補正係数をかけた使用数（係数がない品目はそのまま。切り上げ） */
function usageAdj(f, n, k, factors = {}) {
  const u = usage(f, n, k);
  for (const it of Object.keys(u)) { const x = factors[it]; if (x?.applied && u[it] > 0) u[it] = Math.ceil(u[it] * x.factor); }
  return u;
}
function cleanings(f, bookings, from, to, factors) {
  return bookings.filter(b => b.departure >= from && b.departure <= to).map(b => {
    const st = setupFor(f, bookings.filter(x => x.id !== b.id), b.departure);
    return { date: b.departure, n: st.n, k: st.k, basis: st.full ? `次まで間あり→定員${st.n}名×1泊` : `次 ${md(st.arrival)} ${st.n}名${st.k}泊`, use: usageAdj(f, st.n, st.k, factors) };
   }).sort((a, c) => a.date.localeCompare(c.date)); // 日付順に表示
}
const sumUse = (cl, from, to) => {
  const s = Object.fromEntries(ITEMS.map(i => [i, 0]));
  for (const c of cl) if (c.date >= from && c.date <= to) for (const i of ITEMS) s[i] += c.use[i];
  return s;
};
const occupied = (bookings, date) => bookings.some(b => b.arrival < date && date < b.departure);

// ---- 小屋（富士宮）・入荷待ち（静岡）の記録 ----
const SHED = "linen:shed";
// 11/10に手で送った発注（11/11納品）を一度だけ登録しておく（システム導入前の分）
const SEED = { key: "linen:seed:20261111", items: { "サクヤ": { "シングルシーツ": 10, "シングルカバー": 10, "フェイスタオル": 40 }, "桜ハウス": { "バスタオル": 20, "フェイスタオル": 20 } } };
export async function shedGet(env) {
  const s = (await env.KV.get(SHED, "json")) || {};
  if (!(await env.KV.get(SEED.key))) {
    for (const [f, it] of Object.entries(SEED.items)) { s[f] ||= {}; for (const [n, q] of Object.entries(it)) s[f][n] = (s[f][n] || 0) + q; }
    await env.KV.put(SHED, JSON.stringify(s));
    await env.KV.put(SEED.key, "1");
  }
  return s;
}
async function shedAdd(env, f, items) {
  const s = await shedGet(env); s[f] ||= {};
  for (const [it, q] of Object.entries(items)) if (q > 0) s[f][it] = (s[f][it] || 0) + q;
  await env.KV.put(SHED, JSON.stringify(s));
}
/** HARUの「補充」から呼ぶ：補充した分を小屋から差し引く（0未満にはしない） */
export async function shedTake(env, f, items) {
  if (!env.KV || !FAC[f] || FAC[f].area !== "富士宮") return;
  const s = await shedGet(env);
  if (!s[f]) return;
  for (const { name, qty } of items) if (s[f][name]) s[f][name] = Math.max(0, s[f][name] - (qty || 0));
  await env.KV.put(SHED, JSON.stringify(s));
}
export async function shedClear(env, f) {
  if (!f) { await env.KV.delete(SHED); return; }
  const s = await shedGet(env); delete s[f]; await env.KV.put(SHED, JSON.stringify(s));
}
const PENDING = "linen:pending"; // [{ apply: "YYYY-MM-DD", f, items }]

// ---- 計算 ----
const gasAll = env => fetch(`${env.GAS_URL}?action=getAll`).then(r => r.json());

/**
 * nominal（火 or 金）の発注案を計算する。today は計算の起点（発注を出す日）
 */
export async function computeOrder(env, { today = todayJST(), nominal } = {}) {
  nominal ||= (await orderNominalFor(env, today)) || today;
  const offsets = ORDER_DOW[dow(nominal)];
  if (!offsets) throw new Error(`${nominal} は火曜・金曜ではありません`);
  const token = await getToken(env);
  const all = await gasAll(env);
  if (!all.success) throw new Error(`在庫シート取得エラー: ${all.error || "不明"}`);
  const sheet = Object.fromEntries(all.facilities.map(f => [f.name, Object.fromEntries(f.items.map(i => [i.name, Number(i.current) || 0]))]));
  const shed = await shedGet(env);
  const pending = ((await env.KV.get(PENDING, "json")) || []).filter(p => p.apply > today);
  const out = { today, nominal, areas: [] };
  let factors = {};
  try { factors = await usageFactors(env); } catch (e) { console.error("usageFactors", e.message); }
  out.factors = factors;

  for (const [area, facs] of Object.entries(AREAS)) {
    const delivery = add(nominal, offsets[area]);
    let next = nextDelivery(area, delivery);
    const a = { area, delivery, next, facilities: [] };
    const fetchTo = add(next, 10);
    const bk = {};
    for (const f of facs) {
      bk[f] = (await getBookings(token, `propertyId=${BEDS24_PROPERTIES[f].propId}&departureFrom=${today}&arrivalTo=${add(fetchTo, 30)}`))
        .filter(b => b.status !== "cancelled" && b.status !== "black");
    }
    if (vendorOff(area, delivery)) {
      // 業者の休業で納品がない：次の納品日まで今の在庫で回す（足りない品目は⚠）
      a.closed = true; a.skip = true; a.next = delivery; a.nextReal = nextDelivery(area, delivery);
      // 静岡は休業明けの納品日にゲストが滞在中ならその回も飛ぶので、さらに次の納品日まで見る
      if (area === "静岡") while (occupied(bk[facs[0]], a.nextReal)) a.nextReal = nextDelivery(area, a.nextReal);
    } else if (area === "静岡") {
      const f = facs[0];
      a.skip = occupied(bk[f], delivery);
      if (!a.skip && occupied(bk[f], next)) { a.extendedFrom = next; next = nextDelivery(area, next); a.next = next; }
      if (a.skip) { a.next = delivery; a.nextReal = occupied(bk[f], next) ? nextDelivery(area, next) : next; }
    }
    for (const f of facs) {
      const cfg = FAC[f];
      const coverEnd = a.skip ? a.nextReal : a.next;
      const cl = cleanings(f, bk[f], today, coverEnd, factors[f]);
      const before = sumUse(cl, today, delivery);          // 納品日の清掃までは手元の在庫で回す（納品当日分は使えない）
      const need = sumUse(cl, add(delivery, 1), coverEnd);  // 次の納品日までに使う分
      const rows = [];
      const boost = parBoost(delivery);                      // 一時的な上乗せ（年末年始など）
      if (boost) a.boost = boost.label;
      for (const it of Object.keys(cfg.par)) {
        const par = cfg.par[it] + (boost?.add?.[it] || 0);
        const inSheet = sheet[f]?.[it] ?? 0;
        const inShed = cfg.area === "富士宮" ? (shed[f]?.[it] || 0) : 0;
        const inPend = pending.filter(p => p.f === f).reduce((s, p) => s + (p.items[it] || 0), 0);
        const projected = inSheet + inShed + inPend - before[it];
        let qty = 0;
        if (!a.skip) {
          // 納品時に常備数以上。次の納品時点で常備数を割り込むのは最大10枚まで。
          // すでに割り込んだ状態で納品を迎える（2回連続になる）ときは最大5枚まで
          const dip = projected < par ? DIP_REPEAT : DIP_MAX;
          const target = Math.max(par, need[it] + Math.max(0, par - dip));
          const short = target - projected;
          if (short > 0) qty = Math.ceil(short / UNIT[it]) * UNIT[it];
        }
        const after = projected + qty;
        rows.push({ item: it, sheet: inSheet, shed: inShed, pending: inPend, before: before[it], projected, qty, after, par, need: need[it], short: after < need[it] });
      }
      a.facilities.push({ f, label: cfg.label, rows, cleanings: cl.map(c => ({ date: c.date, n: c.n, k: c.k, basis: c.basis })) });
    }
    out.areas.push(a);
  }
  out.text = orderText(out);
  return out;
}

/** ゆーかさんに送る本文（いつもの書式） */
export function orderText(o) {
  const parts = [];
  for (const a of o.areas) {
    if (a.closed) continue; // 業者の休業日は発注文に入れない
    let s = `📋 ${a.area} ${mdw(a.delivery)}\n`; // 例：📋 富士宮 11/18（水）
    for (const f of a.facilities) {
      s += `\n【${f.label}】\n`;
      // 静岡（nel.）：納品日にゲスト滞在中ならスキップ、発注0なら回収のみ
      if (a.area === "静岡" && a.skip) s += "ゲスト滞在中の為、納品＆回収なし\n";
      else if (a.area === "静岡" && !f.rows.some(r => r.qty > 0)) s += "発注なし、回収のみお願いします\n";
      else s += f.rows.map(r => `${r.item}　${r.qty}`).join("\n") + "\n";
    }
    parts.push(s.trim());
  }
  if (!parts.length) return "（今回、業者への発注はありません）";
  return parts.join("\n\n") + "\n\nよろしくお願いします。";
}

// ---- SORA カード ----
const T = (text, o = {}) => ({ type: "text", text: String(text), wrap: true, size: "xs", ...o });
function card(o, id) {
  const body = [];
  for (const a of o.areas) {
    body.push(T(a.closed ? `${a.area}：${mdw(a.delivery)} 業者休業のため納品なし → 次の納品 ${mdw(a.nextReal)}まで今の在庫で` : a.skip ? `${a.area}：${mdw(a.delivery)} 連泊中のため納品なし` : `${a.area}：${mdw(a.delivery)} 納品 → ${mdw(a.next)}まで${a.extendedFrom ? `（${md(a.extendedFrom)}は連泊でスキップ見込み）` : ""}${a.boost ? `［${a.boost}の上乗せあり：常備数を多めに計算］` : ""}`, { weight: "bold", size: "sm", margin: body.length ? "lg" : "none" }));
    for (const f of a.facilities) {
      const cl = f.cleanings.map(c => `${md(c.date)} ${c.n}名${c.k}泊`).join("・") || "清掃なし";
      body.push(T(`【${f.label}】清掃 ${cl}`, { color: "#555555", margin: "sm" }));
      // 全品目を表で：現在庫（未補充・入荷待ちを含む）／納品日までに使う見込み／発注／納品後／常備
      const SHORT = { "シングルシーツ": "Sシーツ", "シングルカバー": "Sカバー", "ダブルシーツ": "Wシーツ", "ダブルカバー": "Wカバー", "枕カバー": "枕カバー", "バスタオル": "バスタオル", "フェイスタオル": "フェイス", "バスマット": "マット" };
      const cell = (t, o = {}) => ({ type: "text", text: String(t), size: "xs", align: "end", flex: 2, ...o });
      const tr = (cells, o = {}) => ({ type: "box", layout: "horizontal", spacing: "xs", margin: "xs", ...o, contents: cells });
      // 使用＝今日から次の納品日までの清掃で使う見込み、残り＝次の納品の時点で残る数（常備数以上になるよう発注）
      body.push(tr([cell("品目", { align: "start", flex: 3, color: "#888888" }), ...["現在庫", "使用", "発注", "残り", "常備"].map(h => cell(h, { color: "#888888" }))], { margin: "sm" }));
      for (const r of f.rows) {
        const now = r.sheet + r.shed + r.pending;
        const col = r.short ? "#c0392b" : "#333333";
        body.push(tr([
          cell(`${r.short ? "⚠" : ""}${SHORT[r.item] || r.item}`, { align: "start", flex: 3, color: col }),
          cell(now + (r.shed || r.pending ? "*" : ""), { color: col }),
          cell(r.before + r.need ? `−${r.before + r.need}` : "0", { color: "#888888" }),
          cell(r.qty ? `+${r.qty}` : "0", { color: r.qty ? "#d1477a" : "#bbbbbb", weight: r.qty ? "bold" : "regular" }),
          cell(r.after - r.need, { color: col }),
          cell(r.par, { color: "#888888" })
        ]));
      }
      const notes = f.rows.filter(r => r.shed || r.pending).map(r => `${SHORT[r.item]}${r.shed ? ` 未補充${r.shed}` : ""}${r.pending ? ` 入荷待${r.pending}` : ""}`);
      if (notes.length) body.push(T(`* 現在庫に含む：${notes.join("・")}`, { color: "#888888", size: "xxs" }));
      const fx = o.factors?.[f.f] || {};
      const fxOn = Object.entries(fx).filter(([, x]) => x.applied && x.factor !== 1).map(([it, x]) => `${SHORT[it]}×${x.factor}`);
      const fxN = Math.max(0, ...Object.values(fx).map(x => x.samples || 0));
      body.push(T(fxOn.length ? `補正：${fxOn.join("・")}（実績${fxN}回）` : `補正なし（実績${fxN}回／${FACTOR_MIN}回から反映）`, { color: "#888888", size: "xxs" }));
      const sh = f.rows.filter(r => r.short).map(r => `${SHORT[r.item]}は次回納品までに${r.need}枚必要`);
      if (sh.length) body.push(T(`⚠ ${sh.join("・")}`, { color: "#c0392b", size: "xxs" }));
    }
  }
  const btn = (label, action, style = "secondary") => ({ type: "button", style, height: "sm", action: { ...action, label } });
  return {
    type: "flex", altText: `リネン発注案 ${md(o.today)}`,
    contents: { type: "bubble", size: "giga",
      header: { type: "box", layout: "vertical", backgroundColor: "#1a1a1a", paddingAll: "12px", contents: [T(`🧺 リネン発注案 ${mdw(o.today)}`, { color: "#ffffff", weight: "bold", size: "md" }), T("9:30までにゆーかさんへ　使用＝次の納品日までの清掃で使う見込み／残り＝次の納品時の残り", { color: "#cccccc", size: "xxs", wrap: true })] },
      body: { type: "box", layout: "vertical", spacing: "xs", contents: body },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: [
        o.group
          ? btn("ゆーかさんのグループに送る", { type: "postback", data: `linen=${id}&a=send`, displayText: "ゆーかさんのグループに送る" }, "primary")
          : btn("ゆーかさんに送る", { type: "uri", uri: `${o.baseUrl}/linen/share?id=${id}` }, "primary"),
        { type: "box", layout: "horizontal", spacing: "sm", contents: [
          btn("数量を直す", { type: "postback", data: `linen=${id}&a=edit`, displayText: "数量を直す" }),
          btn("今回は送らない", { type: "postback", data: `linen=${id}&a=skip`, displayText: "今回は送らない" })
        ] }
      ] }
    }
  };
}
const target = env => env.SORA_TARGET_ID || env.OWNER_USER_ID;
const draftKey = id => `linen:draft:${id}`;
const todayKey = d => `linen:today:${d}`;

async function pushDraft(env, o, { reply } = {}) {
  const id = o.id || crypto.randomUUID().replace(/-/g, "");
  o.id = id; o.baseUrl = BASE_URL(env); o.group = !!env.LINE_GROUP_LINEN; // グループIDがあれば HARU から直接投稿
  await env.KV.put(draftKey(id), JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 14 });
  await env.KV.put(todayKey(o.today), id, { expirationTtl: 60 * 60 * 24 * 2 });
  const msgs = [card(o, id), { type: "text", text: o.text }];
  if (reply) await sora(env).replyRaw(reply, msgs); else await sora(env).pushMessages(target(env), msgs);
  return id;
}

/** cron（毎朝9:00）：今日が発注日なら案を出す */
export async function runLinenOrder(env, { force = false, nominal } = {}) {
  if (env.LINEN_ORDER !== "on" && !force) return { skipped: "LINEN_ORDER が on ではありません" };
  const today = todayJST();
  nominal ||= await orderNominalFor(env, today);
  if (!nominal) return { skipped: "発注日ではありません", today };
  if (!force && await env.KV.get(todayKey(today))) return { skipped: "本日分は送信済み", today };
  const o = await computeOrder(env, { today, nominal });
  const id = await pushDraft(env, o);
  return { ok: true, id, nominal, text: o.text };
}

/** 5分ごと：9:20を過ぎても送っていなければ1回だけ再通知 */
export async function remindLinen(env) {
  if (env.LINEN_ORDER !== "on" || hmJST() < REMIND_AT || hmJST() > "12:00") return;
  const id = await env.KV.get(todayKey(todayJST()));
  if (!id || !(await orderNominalFor(env))) return; // 発注日以外（手動で出した案）は再通知しない
  const o = await env.KV.get(draftKey(id), "json");
  if (!o || o.sentAt || o.skippedAt || o.remindedAt) return;
  o.remindedAt = new Date().toISOString();
  await env.KV.put(draftKey(id), JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 14 });
  await sora(env).pushMessages(target(env), [card(o, id)]).catch(e => console.error("linen remind", e.message));
}

/** ［ゆーかさんに送る］：記録してから LINE の共有画面へ転送 */
export async function handleShare(env, url) {
  const id = url.searchParams.get("id") || "";
  const o = /^[0-9a-f]{32}$/.test(id) && await env.KV.get(draftKey(id), "json");
  if (!o) return new Response("この発注案は見つかりません（期限切れの可能性があります）", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  if (!o.sentAt && !o.skippedAt) {
    o.sentAt = new Date().toISOString();
    await env.KV.put(draftKey(id), JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 60 });
    await recordOrder(env, o).catch(e => console.error("linen record", e.message));
  }
  return Response.redirect(`https://line.me/R/share?text=${encodeURIComponent(o.text)}`, 302);
}

/** 発注の記録：富士宮は小屋へ、静岡は在庫シート（翌日加算）と入荷待ちへ */
async function recordOrder(env, o) {
  const pend = ((await env.KV.get(PENDING, "json")) || []).filter(p => p.apply > todayJST());
  for (const a of o.areas) {
    if (a.skip) continue;
    for (const f of a.facilities) {
      const items = Object.fromEntries(f.rows.filter(r => r.qty > 0).map(r => [r.item, r.qty]));
      if (!Object.keys(items).length) continue;
      if (a.area === "富士宮") { await shedAdd(env, f.f, items); continue; }
      const apply = add(a.delivery, 1);
      pend.push({ apply, f: f.f, items, id: o.id });
      await fetch(env.GAS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        action: "saveOrder", deliveryDate: apply.replace(/-/g, "/"),
        orders: Object.entries(items).map(([name, qty]) => ({ facility: f.f, name, qty, deliveryDate: apply.replace(/-/g, "/") }))
      }) });
    }
  }
  await env.KV.put(PENDING, JSON.stringify(pend));
}

// ---- SORA の操作 ----
const editMode = { key: u => `linen:edit:${u}` };
const NAME_MAP = { "サクヤ": "サクヤ", "さくや": "サクヤ", "桜ハウス": "桜ハウス", "SAKURA": "桜ハウス", "nel": "nel.shizuoka", "ネル": "nel.shizuoka", "ねる": "nel.shizuoka" };

/** postback linen=… */
export async function handleLinenPostback(env, event, pp) {
  const line = sora(env), id = pp.get("linen"), a = pp.get("a");
  const o = await env.KV.get(draftKey(id), "json");
  if (!o) { await line.reply(event.replyToken, "この発注案は期限切れです。「リネン発注案」で作り直せます。"); return; }
  if (o.sentAt) { await line.reply(event.replyToken, `この発注は ${new Date(o.sentAt).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit" })} に送信・記録済みです。`); return; }
  if (a === "send") {
    if (!env.LINE_GROUP_LINEN) { await line.reply(event.replyToken, "リネン業者グループが未設定です。"); return; }
    o.sentAt = new Date().toISOString();
    await env.KV.put(draftKey(id), JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 60 });
    try { await haru(env).push(env.LINE_GROUP_LINEN, o.text); }
    catch (e) { o.sentAt = null; await env.KV.put(draftKey(id), JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 14 }); await line.reply(event.replyToken, `⚠️ 送信できませんでした：${e.message.slice(0, 120)}`); return; }
    await recordOrder(env, o).catch(e => console.error("linen record", e.message));
    await line.reply(event.replyToken, "✅ ゆーかさんのグループに送信し、発注を記録しました。");
    return;
  }
  if (a === "skip") {
    o.skippedAt = new Date().toISOString();
    await env.KV.put(draftKey(id), JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 14 });
    await line.reply(event.replyToken, "今回は送らない扱いにしました（記録もしません）。");
    return;
  }
  if (a === "edit") {
    await env.KV.put(editMode.key(event.source.userId), id, { expirationTtl: 1800 });
    await line.reply(event.replyToken, "直したい品目だけ、次の形で送ってください（30分以内）。\n\nサクヤ\nバスタオル 40\nフェイスタオル 20\n\n「やめる」で中止");
  }
}

/** 数量修正の入力待ち。処理したら true */
export async function handleLinenEditText(env, event) {
  const u = event.source.userId;
  const id = u && await env.KV.get(editMode.key(u));
  if (!id) return false;
  const line = sora(env), text = event.message.text.trim();
  if (text === "やめる" || text === "キャンセル") { await env.KV.delete(editMode.key(u)); await line.reply(event.replyToken, "修正を中止しました。"); return true; }
  const o = await env.KV.get(draftKey(id), "json");
  if (!o || o.sentAt) { await env.KV.delete(editMode.key(u)); return false; }
  let cur = null, changed = 0;
  const z = text.replace(/[０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xfee0));
  for (const raw of z.split("\n")) {
    const l = raw.trim(); if (!l) continue;
    const it = ITEMS.find(i => l.includes(i));
    const fk = Object.keys(NAME_MAP).find(k => l.includes(k));
    if (fk && !it) { cur = NAME_MAP[fk]; continue; }
    const m = l.match(/(\d+)/);
    if (!it || !m) continue;
    const f = fk ? NAME_MAP[fk] : cur;
    for (const a of o.areas) for (const fa of a.facilities) if (fa.f === f) {
      const r = fa.rows.find(r => r.item === it);
      if (r) { r.qty = Number(m[1]); r.after = r.projected + r.qty; r.short = r.after < r.need; changed++; }
    }
  }
  if (!changed) { await line.reply(event.replyToken, "読み取れませんでした。物件名の行のあとに「品目 数量」を1行ずつ書いてください。「やめる」で中止。"); return true; }
  await env.KV.delete(editMode.key(u));
  o.text = orderText(o);
  await pushDraft(env, o, { reply: event.replyToken });
  return true;
}

/** SORAのテキストコマンド。処理したら true */
export async function handleLinenCommand(env, event, text) {
  const line = sora(env);
  // 「リネン発注案 1/6」：納品日を指定して、その日の分だけ発注案を作る（年末年始のまとめ発注など）
  const dm = text.match(/^リネン発注案\s*(\d{1,2})\/(\d{1,2})$/);
  if (dm) {
    const today = todayJST();
    let y = Number(today.slice(0, 4));
    const mo = Number(dm[1]), dd = Number(dm[2]);
    if (mo < Number(today.slice(5, 7))) y++;
    const D = `${y}-${String(mo).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    const area = Object.keys(DELIVERY_DOW).find(a => DELIVERY_DOW[a].includes(dow(D)));
    if (!area) { await line.reply(event.replyToken, `${mdw(D)}は納品日ではありません（富士宮は水・土、静岡は月・木）。`); return true; }
    if (vendorOff(area, D)) { await line.reply(event.replyToken, `${mdw(D)}は業者の休業日のため、${area}の納品はありません。`); return true; }
    if (D <= today) { await line.reply(event.replyToken, `${mdw(D)}は過ぎています。明日以降の納品日を指定してください。`); return true; }
    let nominal = null;
    for (let i = 1; i <= 3 && !nominal; i++) { const n = add(D, -i); if (ORDER_DOW[dow(n)]?.[area] === i) nominal = n; }
    const o = await computeOrder(env, { today, nominal });
    o.areas = o.areas.filter(a => a.area === area);
    o.text = orderText(o);
    await pushDraft(env, o, { reply: event.replyToken });
    return true;
  }
  if (text === "リネン発注案") {
    const today = todayJST();
    let nominal = await orderNominalFor(env, today);
    if (!nominal) for (let i = 1; i <= 7 && !nominal; i++) if (ORDER_DOW[dow(add(today, i))]) nominal = add(today, i);
    const o = await computeOrder(env, { today, nominal });
    await pushDraft(env, o, { reply: event.replyToken });
    return true;
  }
  if (text === "小屋" || text === "小屋在庫" || text === "未補充") {
    const s = await shedGet(env);
    const lines = Object.entries(s).map(([f, it]) => `【${FAC[f]?.label || f}】\n` + (Object.entries(it).filter(([, q]) => q > 0).map(([n, q]) => `${n}　${q}`).join("\n") || "なし"));
    await line.reply(event.replyToken, `🛖 未補充（富士宮：発注したが、まだ施設に入れていない分）\n${lines.join("\n") || "なし"}\n\nスタッフが「補充」と報告すると自動で減ります。合わないときは「小屋クリア」。`);
    return true;
  }
  if (text.startsWith("小屋登録")) {
    // 手で送った発注（いつもの書式をそのまま貼る）を小屋に加える。富士宮の物件だけ対象
    const add = {}; let cur = null;
    for (const raw of text.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).split("\n").slice(1)) {
      const l = raw.trim(); if (!l) continue;
      const it = ITEMS.find(i => l.includes(i));
      const fk = Object.keys(NAME_MAP).find(k => l.includes(k));
      if (fk && !it) { cur = NAME_MAP[fk]; continue; }
      const m = l.match(/(\d+)\s*$/);
      if (it && m && cur && FAC[cur].area === "富士宮" && Number(m[1]) > 0) (add[cur] ||= {})[it] = (add[cur]?.[it] || 0) + Number(m[1]);
    }
    if (!Object.keys(add).length) { await line.reply(event.replyToken, "読み取れませんでした。1行目に「小屋登録」、続けて発注文（【サクヤ】の行と「品目 数量」の行）を貼ってください。"); return true; }
    for (const [f, items] of Object.entries(add)) await shedAdd(env, f, items);
    await line.reply(event.replyToken, "🛖 小屋に登録しました\n" + Object.entries(add).map(([f, it]) => `【${FAC[f].label}】\n` + Object.entries(it).map(([n, q]) => `${n}　+${q}`).join("\n")).join("\n"));
    return true;
  }
  if (text === "小屋クリア") { await shedClear(env); await line.reply(event.replyToken, "物置小屋の記録を0にしました。"); return true; }
  return false;
}

// ---- 使用数報告の記録（式の調整用） ----
/** HARUの「リネン使用数」（在庫シートの update）を日付・物件ごとに記録する */
export async function logUsage(env, facility, items) {
  if (!env.KV || !FAC[facility]) return;
  const k = `linenuse:${todayJST()}:${facility}`;
  const cur = (await env.KV.get(k, "json")) || {};
  for (const { name, used } of items) if (used != null) cur[name] = (cur[name] || 0) + Number(used);
  await env.KV.put(k, JSON.stringify(cur), { expirationTtl: 60 * 60 * 24 * 400 });
}
/** 記録した使用数と、その日に出発した予約から計算した数を並べる（/admin/linen-usage） */
export async function usageReport(env, days = 30) {
  const token = await getToken(env), today = todayJST(), from = add(today, -days);
  const rows = [];
  for (const f of Object.keys(FAC)) {
    const bk = (await getBookings(token, `propertyId=${BEDS24_PROPERTIES[f].propId}&departureFrom=${from}&arrivalTo=${add(today, 60)}`)).filter(b => b.status !== "cancelled" && b.status !== "black");
    for (let d = from; d <= today; d = add(d, 1)) {
      const rep = await env.KV.get(`linenuse:${d}:${f}`, "json");
      if (!rep) continue;
      const st = setupFor(f, bk, d);
      const n = st.n, k = st.k;
      const est = usage(f, n, k);
      rows.push({ date: d, facility: f, guests: n, nights: k, fullFallback: !!st.full, items: Object.fromEntries(Object.keys(FAC[f].par).map(it => [it, { reported: rep[it] ?? null, model: est ? est[it] : null }])) });
    }
  }
  return { from, to: today, rows };
}

export const bedUseFor = (f, n) => bedUse(FAC[f].bed, n);

/** リネン入力画面用：今日の清掃でセットする「次のゲスト」の人数・泊数 */
export async function nextGuest(env, f) {
  const token = await getToken(env), d = todayJST();
  const bk = (await getBookings(token, `propertyId=${BEDS24_PROPERTIES[f].propId}&arrivalFrom=${d}&arrivalTo=${add(d, 60)}`)).filter(x => x.status !== "cancelled" && x.status !== "black");
  const st = setupFor(f, bk, d);
  return { ...st, arrivalLabel: st.arrival ? mdw(st.arrival) : null };
}
export async function usageLogged(env, f, d = todayJST()) { return env.KV.get(`linenuse:${d}:${f}`, "json"); }

// ---- 使用数の補正（実績 ÷ 予想 の中央値。毎回の発注で自動反映） ----
export const FACTOR_MIN = 10, FACTOR_LO = 0.6, FACTOR_HI = 1.1; // 10回分たまった品目から反映。極端な補正はしない
const median = a => { const x = [...a].sort((p, q) => p - q), m = x.length >> 1; return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2; };
/** 物件・品目ごとの補正係数。12時間キャッシュ */
export async function usageFactors(env, { fresh = false, days = 90 } = {}) {
  if (!fresh) { const c = await env.KV.get("linen:factors", "json"); if (c) return c; }
  const token = await getToken(env), today = todayJST(), from = add(today, -days);
  const out = {};
  for (const f of Object.keys(FAC)) {
    const bk = (await getBookings(token, `propertyId=${BEDS24_PROPERTIES[f].propId}&departureFrom=${from}&arrivalTo=${add(today, 60)}`)).filter(b => b.status !== "cancelled" && b.status !== "black");
    const ratios = {};
    const dates = []; for (let d = from; d < today; d = add(d, 1)) dates.push(d);
    const reps = await Promise.all(dates.map(d => env.KV.get(`linenuse:${d}:${f}`, "json")));
    for (let i = 0; i < dates.length; i++) {
      const d = dates[i], rep = reps[i];
      if (!rep) continue;
      const st = setupFor(f, bk, d), est = usage(f, st.n, st.k);
      if (st.full) continue; // 次の予約まで間があり定員で見積もった清掃は、実際のセット数と比べられないので補正に使わない
      for (const it of Object.keys(FAC[f].par)) if (est[it] > 0 && rep[it] != null) (ratios[it] ||= []).push(rep[it] / est[it]);
    }
    out[f] = {};
    for (const it of Object.keys(FAC[f].par)) {
      const r = ratios[it] || [];
      const m = r.length ? median(r) : null;
      out[f][it] = { samples: r.length, median: m == null ? null : Math.round(m * 100) / 100, factor: m == null ? 1 : Math.round(Math.min(FACTOR_HI, Math.max(FACTOR_LO, m)) * 100) / 100, applied: r.length >= FACTOR_MIN };
    }
  }
  await env.KV.put("linen:factors", JSON.stringify(out), { expirationTtl: 60 * 60 * 36 }); // 毎朝のcronで作り直す
  return out;
}
