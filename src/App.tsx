import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'
import { EventsPage } from './pages/EventsPage'
import { PurchasePage } from './pages/PurchasePage'
import { ConfirmationPage } from './pages/ConfirmationPage'
import { TermsPage } from './pages/TermsPage'
import { AboutPage } from './pages/AboutPage'
import { ContactPage } from './pages/ContactPage'
import { AdminPage } from './pages/AdminPage'
import { AdminEventPage } from './pages/AdminEventPage'
import { AdminDashboardPage } from './pages/AdminDashboardPage'
import { AdminWelcomePage } from './pages/AdminWelcomePage'
import { AdminOrganizersPage } from './pages/AdminOrganizersPage'
import { AdminStripeSettingsPage } from './pages/AdminStripeSettingsPage'
import { AdminEmbedPage } from './pages/AdminEmbedPage'
import { AdminScannerPage } from './pages/AdminScannerPage'
import { AdminPosterPage } from './pages/AdminPosterPage'
import { PosterPlayerPage } from './pages/PosterPlayerPage'

// HashRouter (URL:er som /#/admin), inte BrowserRouter: GitHub Pages har
// ingen serverkonfiguration som kan skicka godtyckliga sökvägar till
// index.html, så en direktnavigering till /admin eller en länk från ett
// biljettmail skulle annars ge ett 404 från GitHub istället för appen.
// Fulare URL:er, men kräver ingen serverkonfiguration - se README.md
// avsnitt 7.
//
// Ingen egen landningssida längre (Tilläggsordern 2026-08-07,
// "Omdöpning: ScenPass -> Rideau", avsnitt 3) - Squarespace har en egen
// sida som länkar direkt till /evenemang. "/" (och alla okända sökvägar)
// redirectar hit istället för att 404:a eller visa en borttagen sida.
export function App() {
  return (
    <HashRouter>
      <Routes>
        <Route path="/" element={<Navigate to="/evenemang" replace />} />
        <Route path="/evenemang/:slug?" element={<EventsPage />} />
        <Route path="/kop/:slug" element={<PurchasePage />} />
        <Route path="/kop/:slug/klar" element={<ConfirmationPage />} />
        {/* Länkarna i biljettmejlet (public/app/biljett/) känner bara ordern. */}
        <Route path="/biljett" element={<ConfirmationPage />} />
        <Route path="/villkor/:slug" element={<TermsPage />} />
        <Route path="/om" element={<AboutPage />} />
        <Route path="/kontakt" element={<ContactPage />} />
        <Route path="/admin" element={<AdminPage />} />
        <Route path="/admin/event/:id" element={<AdminEventPage />} />
        <Route path="/admin/dashboard" element={<AdminDashboardPage />} />
        <Route path="/admin/valkommen" element={<AdminWelcomePage />} />
        <Route path="/admin/organizers" element={<AdminOrganizersPage />} />
        <Route path="/admin/stripe-installning" element={<AdminStripeSettingsPage />} />
        <Route path="/admin/embed" element={<AdminEmbedPage />} />
        <Route path="/admin/skanner" element={<AdminScannerPage />} />
        <Route path="/admin/affischer" element={<AdminPosterPage />} />
        <Route path="/skylt" element={<PosterPlayerPage />} />
        <Route path="*" element={<Navigate to="/evenemang" replace />} />
      </Routes>
    </HashRouter>
  )
}
