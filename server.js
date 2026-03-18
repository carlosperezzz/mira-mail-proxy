const express    = require("express");
const cors       = require("cors");
const Imap       = require("imap");
const { simpleParser } = require("mailparser");
const nodemailer = require("nodemailer");
const fs         = require("fs");
const path       = require("path");

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "10mb" }));

// ── Almacenamiento (Railway Volume si existe, si no carpeta local) ─────────
const STORAGE_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "webmail")
  : path.join(__dirname, "data");
if (!fs.existsSync(STORAGE_DIR)) fs.mkdirSync(STORAGE_DIR, { recursive: true });

const DRAFTS_FILE = path.join(STORAGE_DIR, "drafts.json");

function readJSON(f)    { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return []; } }
function writeJSON(f,d) { fs.writeFileSync(f, JSON.stringify(d, null, 2)); }

// ── Seguridad: PROXY_SECRET ───────────────────────────────────────────────
const SECRET = process.env.PROXY_SECRET;

app.use((req, res, next) => {
  if (req.path === "/") return next(); // health check libre
  if (!SECRET)          return next(); // si no hay secret configurado, pasa
  const token = req.headers["x-proxy-secret"];
  if (token !== SECRET) return res.status(401).json({ error: "Unauthorized" });
  next();
});

// ── Config IMAP/SMTP desde variables de entorno (seguro, no en código) ────
function getImapConfig() {
  return {
    user:     process.env.IMAP_USER,
    password: process.env.IMAP_PASS,
    host:     process.env.IMAP_HOST,
    port:     parseInt(process.env.IMAP_PORT || "993"),
    tls:      process.env.IMAP_TLS !== "false",
    tlsOptions: { rejectUnauthorized: false },
    connTimeout: 20000,
    authTimeout: 15000,
  };
}

function getSmtpConfig() {
  return {
    host:   process.env.SMTP_HOST || process.env.IMAP_HOST,
    port:   parseInt(process.env.SMTP_PORT || "587"),
    secure: process.env.SMTP_PORT === "465",
    auth: {
      user: process.env.IMAP_USER,
      pass: process.env.IMAP_PASS,
    },
    tls: { rejectUnauthorized: false },
  };
}

// ── Helpers IMAP ──────────────────────────────────────────────────────────
function connectImap() {
  return new Promise((resolve, reject) => {
    const imap = new Imap(getImapConfig());
    imap.once("ready",  () => resolve(imap));
    imap.once("error",  reject);
    imap.connect();
  });
}

const p = (fn) => (...args) => new Promise((res, rej) => fn(...args, (e, v) => e ? rej(e) : res(v)));

function openBox(imap, name, ro = true) {
  return new Promise((res, rej) => imap.openBox(name, ro, (e, b) => e ? rej(e) : res(b)));
}
function getBoxes(imap)          { return new Promise((res,rej) => imap.getBoxes((e,b) => e?rej(e):res(b))); }
function imapSearch(imap, c)     { return new Promise((res,rej) => imap.search(c, (e,u) => e?rej(e):res(u))); }
function addFlag(imap, uid, f)   { return new Promise((res,rej) => imap.addFlags([uid], f, e => e?rej(e):res())); }
function delFlag(imap, uid, f)   { return new Promise((res,rej) => imap.delFlags([uid], f, e => e?rej(e):res())); }

function flattenBoxes(boxes, prefix = "") {
  const result = [];
  for (const [name, box] of Object.entries(boxes)) {
    const full = prefix ? `${prefix}${box.delimiter}${name}` : name;
    result.push({ name: full, attribs: box.attribs || [] });
    if (box.children) result.push(...flattenBoxes(box.children, full));
  }
  return result;
}

function fetchHeaders(imap, uids) {
  return new Promise((res, rej) => {
    if (!uids.length) return res([]);
    const msgs = [];
    const f = imap.fetch(uids, { bodies: "", struct: false, envelope: true });
    f.on("message", msg => {
      const m = {};
      msg.once("attributes", a => { m.uid = a.uid; m.flags = a.flags; m.date = a.date; m.envelope = a.envelope; });
      msg.once("end", () => msgs.push(m));
    });
    f.once("error", rej);
    f.once("end",   () => res(msgs));
  });
}

function fetchFull(imap, uid) {
  return new Promise((res, rej) => {
    let raw = "";
    const f = imap.fetch([uid], { bodies: "" });
    f.on("message", msg => {
      msg.on("body", stream => stream.on("data", c => (raw += c.toString("utf8"))));
    });
    f.once("error", rej);
    f.once("end",   () => res(raw));
  });
}

function deleteMsg(imap, uid) {
  return new Promise((res, rej) =>
    imap.addFlags([uid], "\\Deleted", e => {
      if (e) return rej(e);
      imap.expunge(e2 => e2 ? rej(e2) : res());
    })
  );
}

// ── RUTAS ─────────────────────────────────────────────────────────────────

app.get("/", (_, res) => res.json({ status: "ok", service: "webmail-proxy" }));

// Carpetas
app.get("/folders", async (req, res) => {
  let imap;
  try {
    imap = await connectImap();
    const folders = flattenBoxes(await getBoxes(imap));
    imap.end();
    res.json({ folders });
  } catch (e) { if(imap) try{imap.end()}catch{}; res.status(500).json({ error: e.message }); }
});

// Listar mensajes  GET /messages?folder=INBOX&page=1&perPage=25&search=texto
app.get("/messages", async (req, res) => {
  let imap;
  try {
    const folder  = req.query.folder  || "INBOX";
    const page    = parseInt(req.query.page    || "1");
    const perPage = parseInt(req.query.perPage || "25");
    const search  = req.query.search  || null;

    imap = await connectImap();
    await openBox(imap, folder, true);

    let criteria = ["ALL"];
    if (search) criteria = [["OR", ["SUBJECT", search], ["FROM", search]]];

    const allUids  = await imapSearch(imap, criteria);
    const total    = allUids.length;
    const pageUids = [...allUids].reverse().slice((page-1)*perPage, page*perPage);

    const raw = await fetchHeaders(imap, pageUids);
    imap.end();

    const messages = raw.map(m => ({
      uid:     m.uid,
      flags:   m.flags,
      date:    m.date || m.envelope?.date,
      subject: m.envelope?.subject || "(Sin asunto)",
      from:    m.envelope?.from?.[0] || null,
      to:      m.envelope?.to  || [],
      seen:    (m.flags||[]).includes("\\Seen"),
      flagged: (m.flags||[]).includes("\\Flagged"),
    }));

    res.json({ messages, total, page, perPage, folder });
  } catch (e) { if(imap) try{imap.end()}catch{}; res.status(500).json({ error: e.message }); }
});

// Leer mensaje completo  GET /message/:uid?folder=INBOX
app.get("/message/:uid", async (req, res) => {
  let imap;
  try {
    const uid    = parseInt(req.params.uid);
    const folder = req.query.folder || "INBOX";

    imap = await connectImap();
    await openBox(imap, folder, false);
    await addFlag(imap, uid, "\\Seen");
    const raw    = await fetchFull(imap, uid);
    imap.end();

    const parsed = await simpleParser(raw);
    res.json({
      uid,
      subject:     parsed.subject || "(Sin asunto)",
      from:        parsed.from,
      to:          parsed.to,
      cc:          parsed.cc,
      date:        parsed.date,
      text:        parsed.text  || "",
      html:        parsed.html  || null,
      attachments: (parsed.attachments||[]).map(a => ({
        filename:    a.filename,
        contentType: a.contentType,
        size:        a.size,
      })),
    });
  } catch (e) { if(imap) try{imap.end()}catch{}; res.status(500).json({ error: e.message }); }
});

// Marcar / desmarcar flag  POST /flag  { uid, folder, flag, set }
app.post("/flag", async (req, res) => {
  let imap;
  try {
    const { uid, folder = "INBOX", flag = "\\Flagged", set = true } = req.body;
    imap = await connectImap();
    await openBox(imap, folder, false);
    set ? await addFlag(imap, uid, flag) : await delFlag(imap, uid, flag);
    imap.end();
    res.json({ ok: true });
  } catch (e) { if(imap) try{imap.end()}catch{}; res.status(500).json({ error: e.message }); }
});

// Eliminar mensaje  DELETE /message/:uid?folder=INBOX
app.delete("/message/:uid", async (req, res) => {
  let imap;
  try {
    const uid    = parseInt(req.params.uid);
    const folder = req.query.folder || "INBOX";
    imap = await connectImap();
    await openBox(imap, folder, false);
    await deleteMsg(imap, uid);
    imap.end();
    res.json({ ok: true });
  } catch (e) { if(imap) try{imap.end()}catch{}; res.status(500).json({ error: e.message }); }
});

// Enviar correo  POST /send
app.post("/send", async (req, res) => {
  try {
    const { to, cc, bcc, subject, text, html, inReplyTo, references } = req.body;
    const transporter = nodemailer.createTransport(getSmtpConfig());
    const info = await transporter.sendMail({
      from:       process.env.IMAP_USER,
      to, cc, bcc, subject,
      text:       text || "",
      html:       html || undefined,
      inReplyTo,
      references,
    });
    res.json({ ok: true, messageId: info.messageId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Borradores (almacenados en Railway Volume)
app.get("/drafts", (_, res) => res.json({ drafts: readJSON(DRAFTS_FILE) }));

app.post("/drafts", (req, res) => {
  const drafts = readJSON(DRAFTS_FILE);
  const draft  = { id: Date.now(), createdAt: new Date().toISOString(), ...req.body };
  drafts.push(draft);
  writeJSON(DRAFTS_FILE, drafts);
  res.json({ ok: true, draft });
});

app.delete("/drafts/:id", (req, res) => {
  const drafts = readJSON(DRAFTS_FILE).filter(d => d.id !== parseInt(req.params.id));
  writeJSON(DRAFTS_FILE, drafts);
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`✅ Webmail proxy corriendo en puerto ${PORT}`));
