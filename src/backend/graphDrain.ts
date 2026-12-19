import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { CONFIG_PATH } from './config';

const marker = CONFIG_PATH + '.graph-drain';
let fenced = existsSync(marker);
let admitting = 0;

export function graphDraining() { return fenced; }
export function admissionsInFlight() { return admitting; }

export function fenceGraph() {
  if (fenced) return;
  writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
  fenced = true;
}

export function resumeGraph() {
  if (!fenced) return;
  unlinkSync(marker);
  fenced = false;
}

export function requireGraphAdmission() {
  if (fenced) throw Error('graph_window_draining');
}

export async function duringGraphAdmission<T>(dispatch: () => Promise<T>): Promise<T> {
  requireGraphAdmission();
  admitting++;
  try { return await dispatch(); }
  finally { admitting--; }
}
