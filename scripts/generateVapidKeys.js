// Prints a new key pair for web push. Keep the private key secret: put it in
// your secret manager or .env, never in the repository.
//
//   npm run vapid:keys
import { generateVapidKeys } from '../src/utils/webPush.js';

const { publicKey, privateKey } = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${privateKey}`);
