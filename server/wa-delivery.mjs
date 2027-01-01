const normalize = text => String(text || "").replace(/\s+/g, " ").trim();
const serialized = id => typeof id === "string" ? id : id?._serialized || id?.$1;

export async function sendAndVerify(client, groupId, text, wait = ms => new Promise(r => setTimeout(r, ms))) {
  const started = Math.floor(Date.now()/1000);
  const target = normalize(text);
  let messageId = null, ack = 0, sendError = null, observed = false, chatRead = false;
  const events = new Map();
  const matches = m => m?.fromMe && m.timestamp >= started - 600 && normalize(m.body) === target;
  function onAck(m, value) {
    const id = serialized(m.id);
    if (!id || !m.fromMe || serialized(m.to || m.id.remote) !== groupId) return;
    if (id === messageId || matches(m)) events.set(id, Math.max(events.get(id) || 0, value));
  }
  function reconcile() {
    if (!messageId && events.size === 1) messageId = events.keys().next().value;
    if (messageId && events.has(messageId)) ack = Math.max(ack, events.get(messageId));
    return Boolean(messageId && ack >= 1);
  }
  client.on("message_ack", onAck);
  try {
    try {
      const sent = await client.sendMessage(groupId, text, { sendSeen: false });
      messageId = serialized(sent?.id) || null;
      ack = messageId ? sent.ack ?? 0 : 0;
    } catch (err) {
      sendError = err;
    }
    const failures = new Set();
    for (let i=0; i<10 && !reconcile(); i++) {
      await wait(1500);
      if (reconcile()) break;
      let phase = "getChatById";
      try {
        const chat = await client.getChatById(groupId);
        if (serialized(chat?.id) !== groupId) {
          failures.add("chat-id-mismatch");
          continue;
        }
        phase = "fetchMessages";
        const recent = await chat.fetchMessages({ limit: 10 });
        chatRead = true;
        const hit = recent.find(m => matches(m) && (!messageId || serialized(m.id) === messageId));
        if (hit) {
          observed = true;
          messageId ||= serialized(hit.id) || null;
          ack = hit.ack ?? ack;
        }
      } catch (err) {
        failures.add(phase + ":" + (err?.name || "error"));
      }
    }
    const verified = reconcile();
    // "failed" se reintenta: solo si el chat se pudo leer y el mensaje no está.
    const status = verified ? "confirmed" : sendError && chatRead && !observed && !messageId && !events.size ? "failed" : "unconfirmed";
    if (!verified) console.error("WA verification", status, [...failures], "ack", ack, "events", events.size);
    return {groupId, messageId, ack, verified, status, error: status === "failed" ? "sendMessage failed" : null};
  } finally {
    client.off("message_ack", onAck);
  }
}
