
import React from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

function App() {
  const apiBase = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

  const iframeSrc = apiBase
    ? `/hrms/index.html?api=${encodeURIComponent(apiBase)}`
    : '/hrms/index.html';

  return (
    <iframe
      className="hrms-frame"
      src={iframeSrc}
      title="Bright Future HRMS"
      allow="clipboard-read; clipboard-write"
    />
  );
}

createRoot(document.getElementById('root')).render(<App />);
