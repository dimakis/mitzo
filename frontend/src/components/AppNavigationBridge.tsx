import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { registerAppNavigator } from '../lib/app-navigation';

/** Lets native callbacks (push taps) navigate in the router instead of reloading. */
export function AppNavigationBridge() {
  const navigate = useNavigate();
  useEffect(() => registerAppNavigator((path) => navigate(path)), [navigate]);
  return null;
}
