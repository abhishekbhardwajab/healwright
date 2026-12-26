package __PACKAGE__.support;

import io.cucumber.java.After;
import io.cucumber.java.Scenario;

/** Runs around every scenario: clean-up steps, a picture of a failure, and closing the __WHAT__. */
public class Hooks {
    private final Ui ui;

    public Hooks(Ui ui) {
        this.ui = ui;
    }

    @After
    public void finish(Scenario scenario) {
        try {
            if (scenario.isFailed()) {
                byte[] picture = ui.failurePicture();
                if (picture != null) scenario.attach(picture, "image/png", "When it failed");
            }
            ui.runCleanUp();
        } finally {
            ui.close();
        }
    }
}
