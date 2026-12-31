const SUPPORTER_KEY = 'supporter';

export const isSupporterUnlocked = () =>
    localStorage.getItem(SUPPORTER_KEY) === 'true';

export const unlockSupporter = (code) => {
    if (!code || !code.trim()) {
        return Promise.resolve({ valid: false });
    }
    return fetch('/api/supporter/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code.trim() })
    })
        .then((res) => res.json().catch(() => ({ valid: false })))
        .then((data) => {
            if (data && data.valid) {
                localStorage.setItem(SUPPORTER_KEY, 'true');
                return { valid: true };
            }
            return { valid: false, error: data && data.error };
        })
        .catch(() => ({ valid: false, error: 'Unable to verify code right now. Please try again.' }));
};

export const forceUnlockSupporter = () =>
    localStorage.setItem(SUPPORTER_KEY, 'true');

export const resetSupporter = () =>
    localStorage.removeItem(SUPPORTER_KEY);

export const CHECKOUT_URL = 'https://sargonsays.memberful.com/checkout?plan=146420';

// Call in componentDidMount of any page that has a checkout link,
// so Memberful re-scans after React Router client-side navigation.
export const setupMemberful = () => {
    if (window.MemberfulEmbedded) {
        window.MemberfulEmbedded.setup();
    }
};
