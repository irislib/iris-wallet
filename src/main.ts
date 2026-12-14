import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';

function isFramedWindow(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

const target = document.getElementById('app');
if (target) {
  if (isFramedWindow()) {
    const notice = document.createElement('main');
    notice.style.cssText = 'max-width:480px;margin:64px auto;padding:24px;font-family:system-ui,sans-serif;text-align:center;';
    const heading = document.createElement('h1');
    heading.textContent = 'Open in a top-level tab';
    const body = document.createElement('p');
    body.textContent = 'Wallet management cannot be displayed inside an embedded frame.';
    notice.append(heading, body);
    target.replaceChildren(notice);
  } else {
    mount(App, { target });
  }
}
