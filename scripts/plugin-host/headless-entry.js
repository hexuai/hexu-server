import manifest from "plugin-manifest";
import { request } from "./hexu.js";

export default function contribute(ui) {
  const declared = manifest.managerActions || {};
  const ids = Object.keys(declared);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const action = declared[id];
    if (!action || action.rpc !== true || action.hidden) continue;
    ui.action({
      id,
      title: action.title || id,
      input: action.input,
      effect: action.effect,
      run: (input) => request(id, input),
    });
  }
}
