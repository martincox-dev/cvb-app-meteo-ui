import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import wa from "whatsapp-web.js";
const { Chat } = wa;
import { sendAndVerify } from "../server/wa-delivery.mjs";
const group = "test@g.us";
const msg = {fromMe:true, to:group, timestamp:Date.now()/1000, body:"test", id:{$1:"id"}, ack:0};
test("La dependencia normaliza el identificador real del chat sin abrir WhatsApp",()=>{
  assert.equal(new Chat({}, {id:{$1:group}}).id._serialized,group);
});
for (const mode of ["early","late","chat","other","wrong-id","timeout","missing","failed","error-unreadable"]) {
  test("WhatsApp simulado " + mode, async()=>{
    const client = new EventEmitter();
    let calls=0;
    client.sendMessage=async()=>{
      calls++;
      if(mode==="failed" || mode==="error-unreadable") throw Error();
      if(mode==="early") client.emit("message_ack",msg,1);
      return mode==="missing" || mode==="chat" ? undefined : msg;
    };
    client.getChatById=async()=> {
      if(mode==="failed") return {id:{$1:group}, fetchMessages:async()=>[]};
      if(mode!=="chat") throw Error("r");
      return {id:{$1:group}, fetchMessages:async()=>[{...msg,ack:2}]};
    };
    const result=await sendAndVerify(client,group,"test",async()=>{
      if(mode==="late" || mode==="missing") client.emit("message_ack",msg,2);
      if(mode==="other") client.emit("message_ack",{...msg,to:"other@g.us"},2);
      if(mode==="wrong-id") client.emit("message_ack",{...msg,id:{$1:"other"}},2);
    });
    assert.equal(calls,1);
    assert.equal(client.listenerCount("message_ack"),0);
    assert.equal(result.status,mode==="failed"?"failed":["wrong-id","other","timeout","error-unreadable"].includes(mode)?"unconfirmed":"confirmed");
  });
}
