export type PluginLanguage = "auto" | "en" | "zh";
export type Locale = "en" | "zh";

export function detectObsidianLocale(): Locale {
	try {
		if (typeof window !== "undefined" && window.localStorage) {
			const stored = window.localStorage.getItem("language");
			if (stored) {
				return stored.toLowerCase().startsWith("zh") ? "zh" : "en";
			}
		}
	} catch {
		// Ignore restricted storage access
	}
	try {
		if (typeof activeDocument !== "undefined" && activeDocument.documentElement?.lang) {
			return activeDocument.documentElement.lang.toLowerCase().startsWith("zh") ? "zh" : "en";
		}
	} catch {
		// Ignore
	}
	try {
		if (typeof navigator !== "undefined" && navigator.language) {
			return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
		}
	} catch {
		// Ignore
	}
	return "en";
}

let currentLocale: Locale = detectObsidianLocale();

export function resolveLocale(pref: PluginLanguage | undefined): Locale {
	if (pref === "en" || pref === "zh") return pref;
	return detectObsidianLocale();
}

export function setLocale(pref: PluginLanguage | undefined): Locale {
	currentLocale = resolveLocale(pref);
	return currentLocale;
}

export function getLocale(): Locale {
	return currentLocale;
}

export function isZh(locale: Locale = currentLocale): boolean {
	return locale === "zh";
}

export function tr(zh: string, en: string, locale: Locale = currentLocale): string {
	return locale === "zh" ? zh : en;
}

export function formatLocaleDateTime(timestamp: number, locale: Locale = currentLocale): string {
	return new Date(timestamp).toLocaleString(locale === "zh" ? "zh-CN" : "en-US");
}
