import frappe
from werkzeug.wrappers import Response

SERVICE_WORKER = """
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
"""


@frappe.whitelist(allow_guest=True)
def service_worker():
    response = Response(SERVICE_WORKER, mimetype="application/javascript")
    response.headers.set("Service-Worker-Allowed", "/photos/")
    response.headers.set("Cache-Control", "no-cache")
    return response
