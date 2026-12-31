import { createApp } from 'vue';
import SelectionPopup from './components/SelectionPopup.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(SelectionPopup).mount('#app');
