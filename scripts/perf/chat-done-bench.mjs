// `done` 帧延迟基线（#2）：对一个运行中的服务发起 /api/chat，记录
// 分段耗时：响应头（鉴权/限流）、sources 帧（检索完成）、首 token（生成开始）、
// 最后一个 token → done 帧的间隔（即流结束后用户仍在等待的时间）。
// 需要服务已启动（demo 账号 owner@knowledgeai.dev / password123）。
//
//   node scripts/perf/chat-done-bench.mjs [--base http://localhost:3000] [--runs 4] [--kb <id>]
//
// 输出每次：首 token 延迟、token→done 间隔、回答字数。kb 省略时用列表里第一个知识库。
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i > 0 && args[i + 1] ? args[i + 1] : def;
};
const base = arg("base", "http://localhost:3000");
const runs = parseInt(arg("runs", "4"), 10);

const login = await fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "owner@knowledgeai.dev", password: "password123" }),
});
if (!login.ok) {
  console.log(JSON.stringify({ skipped: `login failed: ${login.status}` }));
  process.exit(0);
}
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];

let kbId = arg("kb", "");
if (!kbId) {
  const list = await (await fetch(`${base}/api/knowledge-base`, { headers: { cookie } })).json();
  const kbs = list.kbs ?? list.data ?? list;
  kbId = Array.isArray(kbs) ? kbs[0]?.id : "";
  if (!kbId) {
    console.log(JSON.stringify({ skipped: "no knowledge base" }));
    process.exit(0);
  }
}

const samples = [];
for (let i = 0; i < runs; i++) {
  const t0 = performance.now();
  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ kbId, query: "请详细介绍这个知识库的主要内容，分点说明，尽量完整。", topK: 5 }),
  });
  const headersAt = performance.now();
  if (!res.ok) {
    samples.push({ error: res.status });
    break;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let firstToken = 0;
  let lastToken = 0;
  let doneAt = 0;
  let sourcesAt = 0;
  let chars = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = frame.split("\n").find((l) => l.startsWith("data:"));
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line.slice(5).trim());
      } catch {
        continue;
      }
      const now = performance.now();
      if (ev.type === "token") {
        if (!firstToken) firstToken = now;
        lastToken = now;
        chars += ev.text.length;
      } else if (ev.type === "sources") sourcesAt = now;
      else if (ev.type === "done") doneAt = now;
      else if (ev.type === "error") samples.push({ error: ev.code });
    }
  }
  samples.push({
    headersMs: Math.round(headersAt - t0),
    sourcesMs: Math.round(sourcesAt - t0),
    firstTokenMs: Math.round(firstToken - t0),
    tokenToDoneMs: Math.round(doneAt - lastToken),
    streamMs: Math.round(lastToken - firstToken),
    chars,
  });
  await new Promise((r) => setTimeout(r, 1500));
}

const ok = samples.filter((s) => !s.error);
const med = (k) => ok.map((s) => s[k]).sort((a, b) => a - b)[Math.floor(ok.length / 2)];
console.log(
  JSON.stringify({ kbId: kbId.slice(0, 12), samples, median: ok.length ? { headersMs: med("headersMs"), sourcesMs: med("sourcesMs"), firstTokenMs: med("firstTokenMs"), streamMs: med("streamMs"), tokenToDoneMs: med("tokenToDoneMs") } : null })
);
