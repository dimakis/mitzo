import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { inAppLinkPath, registerAppNavigator } from '../lib/app-navigation';

/** Lets native callbacks (push taps) and plain links to app routes (chat links in
 * messages) navigate in the router instead of reloading the document. */
export function AppNavigationBridge() {
  const navigate = useNavigate();
  useEffect(() => registerAppNavigator((path) => navigate(path)), [navigate]);
  useEffect(() => {
    // Bubble phase on the document: a link's own handler and the router's
    // Links have already run and marked the taps they own.
    const follow = (event: MouseEvent) => {
      const path = inAppLinkPath(event);
      if (path === null) return;
      event.preventDefault();
      navigate(path);
    };
    document.addEventListener('click', follow);
    return () => document.removeEventListener('click', follow);
  }, [navigate]);
  return null;
}
