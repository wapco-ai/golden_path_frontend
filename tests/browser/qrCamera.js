import { expect } from '@playwright/test';
import QRCode from 'qrcode';

export const code = 'QR-RAVAQ-QODS-02';
// Keep the decoded QR real while supplying frames independently of Chrome's fake capture file.
const qr = QRCode.create(`https://example.org/#/location?lat=1&lng=2&floor=5&id=${code}`).modules;
const qrFrame = { size: qr.size, pixels: Array.from(qr.data) };

export async function presentQr(page, action) {
  const count = await page.evaluate(() => window.cameraTracks.length);
  await action.click();
  await expect.poll(() => page.evaluate(() => window.cameraTracks.length)).toBe(count + 1);
  await expect.poll(() => page.locator('.rng-qr-camera video').evaluate(video =>
    video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0
  )).toBe(true);
  await page.evaluate(() => window.showQrFrame());
}

export async function installQrCamera(page) {
  await page.addInitScript(qrFrame => {
    window.cameraTracks = [];
    navigator.mediaDevices.getUserMedia = async () => {
      const scale = 8;
      const quietZone = 4;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = (qrFrame.size + 2 * quietZone) * scale;
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const stream = canvas.captureStream(0);
      const [track] = stream.getVideoTracks();
      window.cameraTracks.push(track);
      track.requestFrame();
      window.showQrFrame = () => {
        track.requestFrame();
        context.fillStyle = '#000';
        for (const [index, black] of qrFrame.pixels.entries()) {
          if (black) context.fillRect(
            (index % qrFrame.size + quietZone) * scale,
            (Math.floor(index / qrFrame.size) + quietZone) * scale,
            scale, scale
          );
        }
      };
      return stream;
    };
  }, qrFrame);
}
