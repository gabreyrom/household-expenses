// Prints a new value for the VAPID_KEYS secret: "<public>.<private>".
// Pipe it to its destination, as in docs/security.md, so that it is never displayed.
import { generateKeyPairSync } from "node:crypto";

const { x, y, d } = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]);
process.stdout.write(`${point.toString("base64url")}.${d}`);
