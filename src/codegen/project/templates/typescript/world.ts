import { After, setDefaultTimeout, setWorldConstructor, Status, World as CucumberWorld } from '@cucumber/cucumber';
import { Api } from './api';
import { TestData } from './test-data';
import { Ui } from './ui';

/** What every step can use as `this`: the __WHAT__, the scenario's data and the API. New for each scenario. */
export class World extends CucumberWorld {
  readonly data = new TestData();
  readonly ui = new Ui();
  readonly api = new Api(this.ui, this.data);
}

setWorldConstructor(World);
// The helpers have their own, shorter waits (UI_TIMEOUT) with better messages.
setDefaultTimeout(300_000);

/** After every scenario: a picture of a failure, clean-up steps, and closing the __WHAT__. */
After(async function (this: World, { result }) {
  try {
    if (result?.status === Status.FAILED) {
      const picture = await this.ui.failurePicture();
      if (picture) this.attach(picture, 'image/png');
    }
    await this.ui.runCleanUp();
  } finally {
    await this.ui.close();
  }
});
