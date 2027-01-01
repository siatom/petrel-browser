import { createApp } from 'vue';
import BookmarkMenu from './components/BookmarkMenu.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(BookmarkMenu).mount('#app');
