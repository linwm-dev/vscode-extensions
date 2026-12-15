import '../pages/home.scss';
import styles from '../react/Card.module.scss';
import { greet as welcome, api } from './helpers';

function local(value) {
  return value;
}

local(welcome('JS'));
api.run();
styles.card__title;
