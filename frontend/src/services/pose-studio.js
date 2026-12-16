import { apiJson } from './http.js';
import { upload } from './upload-quota.js';

// Read-only projection that already contains only enabled connections and models, and does not
// require the API settings page permission. The editing endpoint (/api/ai/configuration) also
// returns disabled entries, which must not be offered in a model picker.
export const getAiResources = surface => apiJson(`/api/ai/resources?surface=${encodeURIComponent(surface)}`);

export function uploadPoseFile(file, endpoint) {
  const body = new FormData();
  body.append('file', file, file.name || 'source');
  return apiJson(endpoint, { method: 'POST', body });
}

// Upload a reference image and return its stored /api/files/ URL. The image-edit upstream only accepts
// multipart files, and the backend can only turn stored /api/files/ URLs (not data: URLs) into files.
export async function uploadReferenceImage(blob, filename, { purpose = '' } = {}) {
  const form = new FormData();
  form.append('files', blob, filename || 'reference.png');
  // Optional tag so the backend can tell which page may delete the file again (see map-stitch).
  if (purpose) form.append('purpose', purpose);
  const data = await upload(form);
  if (data?.quota_exceeded) throw new Error('存储空间不足，参考图上传失败');
  const item = (data?.files || [])[0];
  if (!item?.url) throw new Error('参考图上传失败：服务端未返回文件地址');
  return { url: item.url, name: item.name || filename || 'reference.png', role: '', file_id: item.file_id || '' };
}

export const transferPose = payload => apiJson('/api/pose-studio/transfer', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
});
