chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('app.html') }));

// usage only (a scan ran, how many domains - never the domains or what was found) → Vefogix Studio
importScripts('vefogix-usage.js');
VefogixUsage.init('contact-finder');
chrome.runtime.onInstalled.addListener(d => VefogixUsage.track(d.reason === 'install' ? 'install' : 'update'));
