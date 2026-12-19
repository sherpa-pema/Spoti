// Spoti Shared Pure Utilities (ES Module)

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function sanitizeImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('data:image/')) {
    return escapeHtml(trimmed);
  }
  return '';
}

export function safeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/')
  ) {
    return trimmed;
  }
  return '';
}

export function withAuthTokenForProxyUrl(url) {
  if (!url || typeof url !== 'string') return url;
  if (url.startsWith('/api/download/stream/') && !url.includes('token=')) {
    const token = localStorage.getItem('spoti_token');
    if (token) {
      const sep = url.includes('?') ? '&' : '?';
      return `${url}${sep}token=${encodeURIComponent(token)}`;
    }
  }
  return url;
}

export function showToast(msg) {
  const existing = document.getElementById('spoti-global-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.id = 'spoti-global-toast';
  toast.className = "fixed top-5 left-1/2 -translate-x-1/2 spoti-sheet text-white px-4 py-2.5 rounded-full text-xs font-medium z-50 flex items-center gap-2 transition-all duration-300 transform -translate-y-3 opacity-0 pointer-events-none";
  const dot = document.createElement('span');
  dot.className = "w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0";
  const textSpan = document.createElement('span');
  textSpan.className = "truncate max-w-[280px] sm:max-w-md";
  textSpan.textContent = String(msg ?? '');
  toast.appendChild(dot);
  toast.appendChild(textSpan);
  document.body.appendChild(toast);
  requestAnimationFrame(() => {
    toast.classList.remove('-translate-y-3', 'opacity-0');
    toast.classList.add('translate-y-0', 'opacity-100');
  });
  setTimeout(() => {
    toast.classList.remove('translate-y-0', 'opacity-100');
    toast.classList.add('-translate-y-3', 'opacity-0');
    setTimeout(() => { toast.remove(); }, 300);
  }, 3200);
}
