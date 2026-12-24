
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../src/style.css';

function App() {
  return (
    <iframe
      className="hrms-frame"
      src="/hrms/index.html"
      title="Bright Future HRMS"
      allow="clipboard-read; clipboard-write"
    />
  );
}

createRoot(document.getElementById('root')).render(<App />);