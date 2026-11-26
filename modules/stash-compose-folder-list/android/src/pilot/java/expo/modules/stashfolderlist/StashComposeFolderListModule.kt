package expo.modules.stashfolderlist

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

internal data class FolderRow(
  @Field val id: String = "",
  @Field val title: String = "",
  @Field val subtitle: String = "",
  @Field val thumbnailUri: String? = null,
) : Record

class StashComposeFolderListModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("StashComposeFolderList")
    Constant("enabled") { true }

    View(FolderListView::class) {
      Prop("rows") { view: FolderListView, value: List<FolderRow> -> view.rows = value }
      Prop("mode") { view: FolderListView, value: String -> view.gridMode = value == "grid" }
      Prop("folderName") { view: FolderListView, value: String -> view.folderName = value }
      Prop("refreshing") { view: FolderListView, value: Boolean -> view.refreshing = value }
      Prop("scrollToTopRequest") { view: FolderListView, value: Int -> view.scrollToTopRequest = value }
      Events("onItemClick", "onItemLongPress", "onRefresh")
      OnViewDestroys { view: FolderListView -> view.dispose() }
    }
  }
}
