import { createApp } from 'vue';
import ToolsMenu from './components/ToolsMenu.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(ToolsMenu).mount('#app');
