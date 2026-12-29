import { cleanup, mount, Scroll, View } from "nsh";
import { aiRename, AiRenameSettings } from "../../../src/extensions/ai-rename/integration";

mount(() => {
  aiRename.enable();
  cleanup(() => aiRename.dispose());
  return (
    <View class="flex-1 bg-settings-detail">
      <Scroll class="flex-1" testID="harness-scroll">
        <View class="self-center w-full max-w-[600px] px-5 pt-3 pb-8">
          <AiRenameSettings />
        </View>
      </Scroll>
    </View>
  );
});
