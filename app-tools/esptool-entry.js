// Source of app/vendor/esptool.js. Rebuild:  cd app-tools && npm install && npm run build
import { ESPLoader, Transport } from 'esptool-js';
import { ESP32S3ROM } from './node_modules/esptool-js/lib/targets/esp32s3.js';

// The S3 class inherits the original ESP32's chip-revision lookup, which reads an address the S3 does not
// have. Flashing does not need the revision, so leave it out.
ESP32S3ROM.prototype.getChipRevision = undefined;

export { ESPLoader, Transport };
