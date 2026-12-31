import { createApp } from 'vue';
import AddressSuggestions from './components/AddressSuggestions.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(AddressSuggestions).mount('#app');
window.addressSuggestions.act('ready');
