import React, { useEffect, useState } from 'react';
import { FormattedMessage, useIntl } from 'react-intl';
import { HashRouter as Router, Navigate, Routes, Route, useLocation, useNavigationType } from 'react-router-dom';
import Profile from './pages/Profile';
import FinalSearch from './pages/FinalSearch';
import LangPage from './pages/LangPage';
import LoginPage from './pages/LoginPage';
import MapRouting from './pages/MapRouting';
import Routing from './pages/Routing';
import MapBegin from './pages/MapBegin';
import RouteOverview from './pages/RouteOverview';
import RngStepMapPreview from './pages/RngStepMapPreview';
import Location from './pages/Location';
import Plang from './pages/Plang';
import ProfileInfo from './pages/ProfileInfo';
import Proutes from './pages/Proutes';
import Pfp from './pages/Pfp';
import Notifications from './pages/Notifications';
import Pmap from './pages/Pmap';
import Support from './pages/Support';
import ContactUs from './pages/ContactUs';
import AboutUs from './pages/AboutUs';
import Rules from './pages/Rules';
import Faq from './pages/Faq';
import { Header } from './components/layout/Header';
import { Footer } from './components/layout/Footer';
import RouteRequestLoader from './components/common/RouteRequestLoader';
import LocationShareOverlay from './components/common/LocationShareOverlay';
import { ToastContainer, toast } from 'react-toastify';
import adminRoutes from './routes/adminRoutes';
import { discardReplacedTripHistory, endedTripForLocation, recordPathInHistory } from './utils/navigationHistory';
import useHomeQrEntry from './hooks/useHomeQrEntry';

const useAppStyles = () => {
  const location = useLocation();

  useEffect(() => {
    if (!location.pathname.startsWith('/admin')) {
      import('./App.css');
    }
  }, [location.pathname]);
};


const AppContent = () => {
  const intl = useIntl();
  const location = useHomeQrEntry(intl.locale);
  const navigationType = useNavigationType();
  const endedTrip = endedTripForLocation(location, navigationType);
  const stepPreview = location.pathname === '/rop' && location.state?.stepPreview;
  const guidanceBackground = (location.pathname === '/location' || stepPreview)
    && location.state?.guidanceBackground?.pathname === '/rng' ? location.state.guidanceBackground : null;
  const hideHeaderFooter = location.pathname === '/login' || location.pathname === '/profile'|| location.pathname === '/lang'
    || location.pathname === '/location' || location.pathname === '/' || location.pathname === '/mpr'|| location.pathname === '/fs'
    || location.pathname === '/rop' || location.pathname === '/rng'|| location.pathname === '/mpb'
    || location.pathname === '/plang' || location.pathname === '/pinfo' || location.pathname === '/proutes'
    || location.pathname === '/Pfp' || location.pathname === '/Pmap' || location.pathname.startsWith('/admin') || location.pathname.startsWith('/Support')
    || location.pathname.startsWith('/Rules') || location.pathname.startsWith('/ContactUs') || location.pathname.startsWith('/AboutUs')
    || location.pathname.startsWith('/Faq') || location.pathname.startsWith('/Notifications');

  useAppStyles();

  const [deferredPrompt, setDeferredPrompt] = useState(null);
  const [showInstall, setShowInstall] = useState(false);
  const [finalSearchRevision, setFinalSearchRevision] = useState(0);

  const isRunningAsInstalledApp = () =>
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  useEffect(() => {
    document.title = intl.formatMessage({ id: 'appTitle' });
  }, [intl.locale]);

  useEffect(() => {
    discardReplacedTripHistory(navigationType);
    if (!endedTrip) recordPathInHistory(location.pathname);
  }, [location.key, location.pathname, navigationType, endedTrip]);

  useEffect(() => {
    const handleDestinationUpdate = () => {
      if (location.pathname === '/fs') {
        setFinalSearchRevision((value) => value + 1);
      }
    };

    window.addEventListener('goldenpath:destination-updated', handleDestinationUpdate);
    return () => window.removeEventListener('goldenpath:destination-updated', handleDestinationUpdate);
  }, [location.pathname]);

  useEffect(() => {
    if (isRunningAsInstalledApp() || localStorage.getItem('pwaInstalled') === 'true') {
      setShowInstall(false);
      return;
    }

    const handler = (e) => {
      e.preventDefault();
      setDeferredPrompt(e);
      setShowInstall(true);
    };

    const onAppInstalled = () => {
      localStorage.setItem('pwaInstalled', 'true');
      setDeferredPrompt(null);
      setShowInstall(false);
    };

    window.addEventListener('beforeinstallprompt', handler);
    window.addEventListener('appinstalled', onAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handler);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  const handleInstallClick = () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt.userChoice.finally(() => {
        setDeferredPrompt(null);
        setShowInstall(false);
      });
    }
  };
  const handleClosePrompt = () => {
    setShowInstall(false);
  };

  const isAdminRoute = location.pathname.startsWith('/admin');

  if (endedTrip) return <Navigate to="/mpb" replace state={{ finishedTrip: endedTrip.position }} />;

  return (
    <div className={`app ${isAdminRoute ? 'no-app-styles' : ''}`}>
      {!hideHeaderFooter && <Header />}
      <main className={`main-content ${hideHeaderFooter ? 'no-header-footer-layout' : ''}`}>
        {/* Stylish PWA Install Modal Prompt */}
        {showInstall && (
          <div className="pwa-install-overlay">
            <div className="pwa-install-dialog">
              <h3>
                <FormattedMessage id="pwaInstallTitle" />
              </h3>
              <p>
                <FormattedMessage id="pwaInstallPrompt" />
              </p>
              <button className="pwa-install-btn" onClick={handleInstallClick}>
                <FormattedMessage id="pwaInstallButton" />
              </button>
              <br />
              <button className="pwa-install-close" onClick={handleClosePrompt}>
                <FormattedMessage id="pwaCloseButton" />
              </button>
            </div>
          </div>
        )}
        <Routes location={guidanceBackground ?? location}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/profile" element={<Profile />} />
          <Route path="/fs" element={<FinalSearch key={`shared-destination-${finalSearchRevision}`} />} />
          <Route path="/rop" element={<RouteOverview />} />
          <Route path="/" element={<LangPage />} />
          <Route path="/mpr" element={<MapRouting/>} />
          <Route path="/rng" element={
            <div style={{ display: guidanceBackground ? 'none' : 'contents' }}>
              <Routing stepPreviewActive={Boolean(stepPreview && guidanceBackground)} />
            </div>
          } />
          <Route path="/location" element={<Location />} />
          <Route path="/mpb" element={<MapBegin />} />
          <Route path="/pinfo" element={<ProfileInfo />} />
          <Route path="/pmap" element={<Pmap />} />
          <Route path="/plang" element={<Plang />} />
          <Route path="/rules" element={<Rules />} />
          <Route path="/notifications" element={<Notifications />} />
          <Route path="/support" element={<Support />} />
          <Route path="/contactus" element={<ContactUs />} />
          <Route path="/aboutus" element={<AboutUs />} /><Route path="/contactus" element={<ContactUs />} />
          <Route path="/proutes" element={<Proutes />} />
          <Route path="/Pfp" element={<Pfp />} />
          <Route path="/faq" element={<Faq />} />
          {adminRoutes}
        </Routes>
        {guidanceBackground && (
          <Routes location={location}>
            <Route path="/location" element={<Location />} />
            {stepPreview && <Route path="/rop" element={<RngStepMapPreview preview={stepPreview} />} />}
          </Routes>
        )}
      </main>
      {!hideHeaderFooter && <Footer />}
    </div>
  );
};

function App() {
  const [isRTL, setIsRTL] = useState(document.documentElement.dir === 'rtl');

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsRTL(document.documentElement.dir === 'rtl');
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['dir']
    });
    return () => observer.disconnect();
  }, []);

  return (
    <Router future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <ToastContainer
        position={isRTL ? toast.POSITION.TOP_LEFT : toast.POSITION.TOP_RIGHT}
        rtl={isRTL}
        toastClassName="custom-toast"
      />
      <RouteRequestLoader />
      <LocationShareOverlay />
      <AppContent />
    </Router>
  );
}

export default App;
