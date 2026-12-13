import { getNavigationOptions, getRuntimeCapabilities } from '../services/navigationPolicy.js';
import { normalizeFloor } from './floors.js';

const legacyFloors = [0, -1];
const imageTypes = {jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp'};

// Map and cultural catalogs already use routing_floors. Narrow the two limited features
// to the floors supported by their server operations and available basemaps.
export function operationFloors(feature) {
  const floors = getRuntimeCapabilities().floors?.[feature];
  if (!Array.isArray(floors)) return legacyFloors.slice();
  const normalized = [...new Set(floors.map(normalizeFloor).filter(f => f !== null))];
  return feature === 'guidance' ? legacyFloors.filter(f => normalized.includes(f)) : normalized;
}

export function operationFloor(value, feature) {
  const floor = normalizeFloor(value);
  return floor !== null && operationFloors(feature).includes(floor) ? floor : null;
}

export function guidanceLimits() {
  const options = getNavigationOptions();
  const server = getRuntimeCapabilities().guidance;
  const limit = (configured, cap) => Number.isInteger(cap) && cap >= 0 ? Math.min(configured,cap) : configured;
  const extensions = Object.keys(imageTypes).filter(ext => !Array.isArray(server?.extensions) || server.extensions.includes(ext));
  return {
    count: limit(options.guidance_max_images, server?.max_images),
    kilobytes: limit(options.guidance_image_kb, server?.max_kb),
    accept: [...new Set(extensions.map(ext=>imageTypes[ext]))].join(','),
    extensions, radius: options.guidance_default_radius_m
  };
}

export function guidanceUploadIssue(files, existing, limits = guidanceLimits()) {
  const remaining = Math.max(0, limits.count - existing);
  if (files.length > remaining) return `حداکثر می‌توانید ${remaining} تصویر دیگر آپلود کنید`;
  for (const file of files) {
    const ext = file.name?.split('.').pop()?.toLowerCase();
    if (!limits.extensions.includes(ext) || (file.type && file.type !== imageTypes[ext])) {
      return `نوع تصویر «${file.name}» مجاز نیست.`;
    }
    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > limits.kilobytes * 1024) {
      return `حجم هر تصویر باید بیشتر از صفر و حداکثر ${limits.kilobytes} کیبی‌بایت باشد.`;
    }
  }
  return null;
}

export function readGuidanceImages(files, read = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reader.onabort = () => reject(new Error('image read failed'));
  reader.readAsDataURL(file);
})) {
  return Promise.all(files.map(async file => ({
    file, name: file.name, size: file.size, type: file.type, url: await read(file)
  })));
}
