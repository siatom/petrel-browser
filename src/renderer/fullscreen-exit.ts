import { createApp } from 'vue';
import FullscreenExit from './components/FullscreenExit.vue';
import './styles/base.css';
import { setLanguage } from './i18n';

setLanguage(new URLSearchParams(location.search).get('language'));
createApp(FullscreenExit).mount('#app');
