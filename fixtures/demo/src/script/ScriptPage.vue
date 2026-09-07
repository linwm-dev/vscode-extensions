<template>
  <UserCard />
  <div :class="styles.card__title" class="home-page" />
  <button @click="local('template')">{{ title }}</button>
  <input v-model="form.title" />
</template>

<script setup>
import '../pages/home.scss';
import styles from '../react/Card.module.scss';
import UserCard from '../components/UserCard.vue';
import { greet as welcome, api } from './helpers';

function local(value) {
  return value;
}

local(welcome('Vue'));
api.run();
import { ref } from 'vue';
const title = ref('hello');
const form = ref({ title: 'form' });
</script>
