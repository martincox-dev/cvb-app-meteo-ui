import test from "node:test";
import assert from "node:assert/strict";
import { createWatchdog } from "../server/health-watchdog.mjs";
process.env.RUNTIME_TEST_MODE = "1";
const { deliveryChecks, sourceResult, doSendAlertToGroups } = await import("../server/runtime.mjs");
import { EventEmitter } from "node:events";

test("Conserva el resultado del hijo aunque el marcador llegue en dos fragmentos", async () => {
  for (const status of ["confirmed", "unconfirmed"]) {
    const result = { results: [{ groupId: "test", status }] };
    const received = await doSendAlertToGroups("test", "test", () => {
      const child = Object.assign(new EventEmitter(), {stdout:new EventEmitter(),stderr:new EventEmitter()});
      queueMicrotask(() => {
        child.stdout.emit("data", "WA_SEND_");
        child.stdout.emit("data", "RESULT " + JSON.stringify(result) + "\n");
        child.emit("close", 0);
      });
      return child;
    });
    assert.deepEqual(received, result);
  }
});

test("La supervisión externa no usa el teléfono ni declara avisado el fallo", async () => {
  const data = new Map();
  const store = {load:k=>data.get(k), save:(k,v)=>data.set(k,v)};
  const w = createWatchdog({ checks:deliveryChecks([{alert_key:"a",status:"agotado"}]), store, notify:null });
  assert.equal((await w.runOnce()).sent,false);
  assert.equal(w.getSnapshot().checks["delivery:a"].ok,false);
  assert.equal(data.get("delivery:a").alertedAt,null);
});

test("Una fuente funcional basta", () => {
  assert.equal(sourceResult(null).ok, null);
  assert.equal(sourceResult({rss:true}).ok, true);
  assert.equal(sourceResult({api:true}).ok, true);
  assert.equal(sourceResult({}).ok, false);
});

test("Margen, caducidad y envíos ambiguos", () => {
  const row = { first_seen: 100, status:"parcial" };
  assert.equal(deliveryChecks([row], 200).length, 0);
  assert.equal(deliveryChecks([row], 1000000).length, 1);
  assert.equal(deliveryChecks([{...row,valid_to:"2020-01-01"}]).length, 0);
  assert.equal(deliveryChecks([{status:"enviado",uncertain:1}]).length, 1);
  assert.equal(deliveryChecks([{status:"enviado"}]).length, 0);
});

test("Agotado solo avisa una vez incluso tras reiniciar", async () => {
  const data = new Map();
  const store = {load:k=>data.get(k),save:(k,v)=>data.set(k,v)};
  let count = 0;
  for (const now of [100, 90000000]) {
    const checks = async () => deliveryChecks([{alert_key:"a", status:"agotado"}]);
    await createWatchdog({checks, store, now:()=>now, notify:async()=>count++}).runOnce();
  }
  assert.equal(count,1);
});

function hijo(lines, code) {
  return () => {
    const child = Object.assign(new EventEmitter(), {stdout:new EventEmitter(),stderr:new EventEmitter()});
    queueMicrotask(() => {
      for (const line of lines) child.stdout.emit("data", line + "\n");
      child.emit("close", code);
    });
    return child;
  };
}

test("Lo que pudo salir no se reintenta aunque el hijo acabe mal", async () => {
  const ok = 'WA_SEND_RESULT {"results":[{"groupId":"test","status":"confirmed"}]}';
  assert.equal((await doSendAlertToGroups("test", "t", hijo(["WA_SEND_STARTED test", ok], 4))).results[0].status, "confirmed");
  assert.equal((await doSendAlertToGroups("test", "t", hijo(["WA_SEND_STARTED test"], 4))).results[0].status, "unconfirmed");
});

test("Un fallo anterior al envío o comprobado sí se reintenta", async () => {
  await assert.rejects(doSendAlertToGroups("test", "t", hijo([], 5)));
  const ko = 'WA_SEND_RESULT {"results":[{"groupId":"test","status":"failed"}]}';
  await assert.rejects(doSendAlertToGroups("test", "t", hijo(["WA_SEND_STARTED test", ko], 2)));
});
