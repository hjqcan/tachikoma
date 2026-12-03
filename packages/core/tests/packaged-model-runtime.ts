import type * as PiSdk from '@earendil-works/pi-coding-agent';
import { dirname } from 'node:path';

// Inject the offline provider into the same SDK instance that the installed core uses.
const coreDist = dirname(Bun.resolveSync('@hjqcan/tachikoma-core', import.meta.dir));
export const { ModelRuntime }: typeof PiSdk = await import(
  Bun.resolveSync('@earendil-works/pi-coding-agent', coreDist)
);
