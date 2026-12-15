const assert = require("node:assert/strict");
const test = require("node:test");

const { read } = require("./helper");

const html = read("index.html");
const css = read("style.css");
const js = read("script.js");
const NL = String.fromCharCode(10);

function setupPage() {
  const nodes = new Map();
  const field = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", checked: false, classList: { add() {}, remove() {} }, handlers: {},
      select() {}, append() {}, setAttribute() {}, replaceChildren() {}, querySelector: field,
      addEventListener(event, fn) { (this.handlers[event] ||= []).push(fn); },
      fire(event) { return Promise.all(this.handlers[event].map(fn => fn())); },
      click() { return this.fire("click"); }
    });
    return nodes.get(id);
  };
  const document = { getElementById: field, createElement: () => field(Symbol()), addEventListener() {} };
  const window = { i18n: { apply() {}, restoreCarriedState() {}, t: key => key } };
  let rejectCopy;
  const clipboard = { writeText: () => new Promise((resolve, reject) => { rejectCopy = reject; }) };
  const pending = new Map();
  const run = new Function("document", "window", "navigator", "setTimeout", "clearTimeout", js + NL + "setupUI();");
  run(document, window, { clipboard }, (fn, ms) => pending.set(ms, fn), () => {});
  return { field, document, pending, deny: () => rejectCopy() };
}

test("入力や条件が変わると古い結果も許可待ちのコピーも無効になる", async () => {
  const { field, document, deny } = setupPage();
  let copies = 0;
  document.execCommand = () => { copies++; return true; };
  const input = field("inputUrls");
  const output = field("outputUrls");
  input.value = "https://example.org/item?utm_source=a";
  for (const id of ["inputUrls", "customParams", "amazonMode", "strictBlocklist"]) {
    await field("btnClean").click();
    assert.equal(output.value, "https://example.org/item");
    const job = field("btnCopy").click();
    await field(id).fire(["inputUrls", "customParams"].includes(id) ? "input" : "change");
    deny();
    await job;
    assert.equal(output.value, "");
    assert.equal(field("btnCopy").disabled, true);
    assert.equal(field("stats").hidden, true);
    assert.equal(copies, 0);
  }
});

test("一括処理の待機中にクリアした結果は復活しない", async () => {
  const { field, pending } = setupPage();
  field("inputUrls").value = Array(11).fill("https://example.com/").join(NL);
  const job = field("btnClean").click();
  await field("btnClear").click();
  pending.get(50)();
  await job;
  assert.equal(field("outputUrls").value, "");
  assert.equal(field("btnClean").disabled, false);
});

test("言語切替で保存拒否中も除去設定と内訳の再計算を引き継ぐ", () => {
  const { field, document } = setupPage();
  const window = {};
  const location = { search: "?lang=ja", href: "https://example.com/", assign() {} };
  new Function("document", "window", "location", "localStorage", read("i18n.js"))(document, window, location, null);
  field("customParams").value = "extra";
  field("strictBlocklist").checked = field("amazonMode").checked = true;
  field("outputUrls").value = "https://example.org/";
  window.i18n.setLanguage("en");
  field("customParams").value = "";
  field("strictBlocklist").checked = field("amazonMode").checked = false;
  assert.equal(window.i18n.restoreCarriedState(), true);
  assert.equal(window.name, "");
  assert.equal(field("customParams").value, "extra");
  assert.ok(field("strictBlocklist").checked && field("amazonMode").checked);
});

test("CSPを置き、不要なunsafe-inlineを含まない", () => {
  const match = html.match(/Content-Security-Policy" content="([^"]+)"/);
  assert.ok(match, "meta CSPがない");
  const csp = match[1];
  assert.doesNotMatch(csp, /'unsafe-inline'/);
  assert.doesNotMatch(csp, /'unsafe-eval'/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'self'/);
  assert.match(csp, /form-action 'self'/);
});

test("style属性とインラインハンドラーを書かない", () => {
  // マークアップの style 属性と setAttribute("style", ...) は CSP の style-src-attr に触れる。
  // element.style への書き込み（CSSOM）は触れないが、
  // 出し入れは hidden 属性に寄せて、状態を1か所にまとめる。
  for (const [name, source] of [["index.html", html], ["script.js", js]]) {
    assert.doesNotMatch(source, /\sstyle\s*=\s*"/, `${name} にstyle属性がある`);
    assert.doesNotMatch(source, /\son[a-z]+\s*=\s*"/, `${name} にインラインハンドラーがある`);
  }
  assert.doesNotMatch(js, /\.style\.display\s*=/, "出し入れは hidden 属性に寄せる");
  assert.doesNotMatch(js, /setAttribute\(\s*["']style["']/, "setAttribute('style') は style-src-attr に触れる");
  assert.match(css, /\[hidden\]\{\s*[\r\n]\s*display: none !important;/);
});

test("外部への通信と外部リソースを持ち込まない", () => {
  for (const [name, source] of [["index.html", html], ["script.js", js], ["style.css", css]]) {
    assert.doesNotMatch(source, /https?:\/\/[a-z0-9.-]+\/[^"')\s]*\.(js|css|woff2?)/i, `${name} が外部リソースを読んでいる`);
    assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|new WebSocket/, `${name} に通信がある`);
  }
});

test("ヘルプはダイアログとして組み立てる", () => {
  assert.match(html, /id="helpModal"[^>]*role="dialog"/);
  assert.match(html, /id="helpModal"[^>]*aria-modal="true"/);
  assert.match(html, /id="helpModal"[^>]*aria-labelledby="helpModalTitle"/);
  assert.match(html, /id="helpModalTitle"/);

  // 開いた元へフォーカスを戻し、開いている間はTabが外へ出ない
  assert.match(js, /lastFocused = document\.activeElement;/);
  assert.match(js, /lastFocused\.focus\(\)/);
  assert.match(js, /if \(e\.key !== "Tab"\) return;/);
  assert.match(js, /aria-hidden", "false"/);
});

test("トーストが読み上げへ伝わる", () => {
  assert.match(html, /id="toast"[^>]*role="status"/);
  assert.match(html, /id="toast"[^>]*aria-live="polite"/);
});

test("操作要素の当たり判定を44pxにそろえる", () => {
  // チェックボックス本体は18pxのままだが、囲うラベルが44pxある。
  // 本文中のリンクは文の一部なので対象外とする。
  assert.match(css, /\.btn,[\s\S]{0,200}min-height: 44px;/);
  assert.match(css, /\.checkbox,[\s\S]{0,200}min-height: 44px;/);
});

test("すべてのbutton要素にtypeがある", () => {
  const buttons = html.match(/<button[^>]*>/g) || [];
  assert.ok(buttons.length > 0);
  for (const button of buttons) {
    assert.match(button, /type="button"|type="submit"/, `type未指定: ${button}`);
  }
});

test("2列に並べる枠は狭い画面で縮む", () => {
  // 1fr のままだと中身の最小幅で押し広げられる
  assert.doesNotMatch(css, /grid-template-columns:\s*1fr 1fr/);
  assert.doesNotMatch(css, /minmax\(\d+px, 1fr\)/);
});
