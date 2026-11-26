package expo.modules.stashfolderlist

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// The default and release variants never register a native view or depend on Compose.
class StashComposeFolderListModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("StashComposeFolderList")
    Constant("enabled") { false }
  }
}
