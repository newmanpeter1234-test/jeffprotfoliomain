import { useEffect, useState } from 'react';
const KEY = 'jeffsec-admin-photo';
export function useAdminPhoto(fallback: string) {
  const [src, setSrc] = useState(() => {
    try { return localStorage.getItem(KEY) || fallback; } catch { return fallback; }
  });
  useEffect(() => {
    fetch('/api/admin?action=state').then(r => r.json()).then(s => {
      const url = s.settings?.photo || s.photo?.url || s.photo;
      if (typeof url === 'string' && url) {
        try { localStorage.setItem(KEY, url); } catch {}
        if (url !== src) { const img = new Image(); img.onload = () => setSrc(url); img.src = url; }
      }
    }).catch(() => {});
  }, []);
  return src;
}
