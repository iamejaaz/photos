import { stopSession } from './session'
import { signOut as revoke } from './auth'
import { stopSiteBackup } from './backup'
import { trimMediaCache } from './media'
import { clearOfflineData } from './offline'
import { siteOrigin, secureSite } from './site'
import { forgetAccount, markSignedOut, rememberSiteAddress, saveSite, savedAccounts, savedSite, reloadApp } from './sites'

export async function signOutOfThisSite() {
  await stopSession()
  const url = siteOrigin()
  const site = await savedSite()
  await stopSiteBackup(url)
  await trimMediaCache(0)
  await clearOfflineData()
  await revoke(url, site?.clientId ?? '').catch(() => {})
  await forgetAccount(url)
  await rememberSiteAddress(url)
  await markSignedOut(url)
  await saveSite((await savedAccounts()).find((item) => secureSite(item.url)) ?? null)
  reloadApp()
}
