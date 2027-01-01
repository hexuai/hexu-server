// Worker thread of porffor-latency.mjs. The clients there parse streamed updates, and a ping timed on
// their event loop would count that as delay of the daemon.
import { parentPort, workerData } from "node:worker_threads";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const socket = new WebSocket(workerData.url);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("no connection")); });
const waiting = new Map();
socket.onmessage = ({ data }) => {
  if (typeof data !== "string" || !data.includes('"pong"')) return;
  const at = performance.now(), { message } = JSON.parse(data);
  waiting.get(message?.payload?.requestId)?.(at);
};
socket.send(JSON.stringify({ type: "hello", clientId: "latency-probe", clientType: "cli", protocolVersion: 1, appVersion: "0.23.0" }));
await new Promise((resolve) => { parentPort.once("message", resolve); parentPort.postMessage("ready"); });
const samples = [], end = performance.now() + workerData.seconds * 1000;
for (let i = 0; performance.now() < end; i++) {
  const requestId = `ping-${i}`;
  const answered = new Promise((resolve) => waiting.set(requestId, resolve));
  const sent = performance.now();
  socket.send(JSON.stringify({ type: "session", message: { type: "ping", requestId, clientSentAt: Date.now() } }));
  samples.push(await Promise.race([answered, sleep(20_000).then(() => { throw new Error("a ping got no answer"); })]) - sent);
  waiting.delete(requestId);
  // spread over time, or a stop is counted once however long it is
  await sleep(3 + (i % 7));
}
socket.close();
parentPort.postMessage(samples);
