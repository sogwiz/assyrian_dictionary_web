// Lightweight GA4 event wrapper. Safe no-op when gtag is not loaded (e.g. dev/localhost).
export function trackEvent({ category, action, label } = {}) {
  if (typeof window !== 'undefined' && typeof window.gtag === 'function') {
    window.gtag('event', action || 'interaction', {
      event_category: category,
      event_label: label
    });
  }
}

export function trackModalView(path) {
  if (typeof window !== 'undefined' && typeof window.gtag === 'function') {
    window.gtag('event', 'modal_view', {
      page_path: path
    });
  }
}
