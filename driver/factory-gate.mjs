// The Forge's plain check before Cole Medin's factory starts a lap. Each project's factory timer runs factory-gate.py
// (beside this file) in place of his `factory/consumer.py schedule fire`, through a systemd drop-in beside his unit.
// His unit and his consumer.py stay exactly as his installer wrote them, so every Forge server runs the same factory.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_DROPIN = "forge-gate.conf";
export const GATE_FILE = fileURLToPath(new URL("./factory-gate.py", import.meta.url));
const FIRE = /^ExecStart=(\S+)\s+(\S*\/factory\/consumer\.py)\s+schedule\s+fire\s*$/;

// units: the folder of the factory account's user units; gate: the factory-gate.py the drop-ins name; checkout: only that
// project's trigger, or every project's when null. -> the drop-ins written (paths), each owned like the folder.
export function gateTriggers(units, gate, checkout = null) {
  let names = [];
  try { names = fs.readdirSync(units).filter(n => /^archonfactory-.*\.service$/.test(n)); } catch { return []; }
  let owner = null;
  try { const st = fs.statSync(units); owner = [st.uid, st.gid]; } catch { /* left as written */ }
  const written = [];
  for (const name of names) {
    let text = "";
    try { text = fs.readFileSync(path.join(units, name), "utf8"); } catch { continue; }
    const lines = text.split("\n").map(line => line.trim());
    if (checkout && !lines.includes(`WorkingDirectory=${checkout}`)) continue;
    const fire = lines.map(line => FIRE.exec(line)).find(Boolean);
    if (!fire) continue;
    const folder = path.join(units, `${name}.d`);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, GATE_DROPIN);
    fs.writeFileSync(file, `[Service]\n# The Forge: a plain check of GitHub runs first; Cole Medin's consumer.py stays as his installer wrote it.\nExecStart=\nExecStart=${fire[1]} ${gate} ${fire[2]} schedule fire\n`);
    if (owner) { try { fs.chownSync(folder, ...owner); fs.chownSync(file, ...owner); } catch { /* not root: already the owner's */ } }
    written.push(file);
  }
  return written;
}
