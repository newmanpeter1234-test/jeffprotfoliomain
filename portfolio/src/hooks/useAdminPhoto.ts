import { useEffect, useState } from 'react';
export function useAdminPhoto(fallback: string) {
  const [src, setSrc] = useState(fallback);
  useEffect(() => {
    fetch('/api/admin?action=state').then(r => r.json()).then(s => {
      const url = s.settings?.photo || s.photo?.url || s.photo;
      if (typeof url === 'string' && url) setSrc(url);
    }).catch(() => {});
  }, []);
  return src;
}
