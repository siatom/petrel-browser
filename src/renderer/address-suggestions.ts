import { createApp } from 'vue';
import AddressSuggestions from './components/AddressSuggestions.vue';
import './styles/base.css';

createApp(AddressSuggestions).mount('#app');
window.addressSuggestions.act('ready');
