package expo.modules.stashfolderlist

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import android.view.View
import android.widget.LinearLayout
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

internal class FolderListView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true
  private val onItemClick by EventDispatcher<Map<String, String>>()
  private val onItemLongPress by EventDispatcher<Map<String, String>>()
  private val onRefresh by EventDispatcher<Unit>()

  var rows by mutableStateOf(emptyList<FolderRow>())
  var gridMode by mutableStateOf(false)
  var folderName by mutableStateOf("")
  var refreshing by mutableStateOf(false)
  var scrollToTopRequest by mutableStateOf(0)

  // Owned by the native view, not the composition: retain each layout's offset
  // if the RN stack temporarily detaches this view while another screen is open.
  private val listState = LazyListState()
  private val gridState = LazyGridState()
  private var handledScrollRequest = 0
  private val content = ComposeView(context).apply {
    id = View.generateViewId()
    setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
    // Like ExpoComposeView, reset on the Compose host's attachment: native-stack
    // can reuse this view under a new Fragment view tree after the previous
    // lifecycle owner disposed its composition. Keep the scroll state above.
    addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
      override fun onViewAttachedToWindow(view: View) = disposeComposition()
      override fun onViewDetachedFromWindow(view: View) = Unit
    })
    setContent {
      MaterialTheme(colorScheme = stashColors) {
        val request = scrollToTopRequest
        val isGrid = gridMode
        LaunchedEffect(request, isGrid) {
          if (request != handledScrollRequest) {
            if (isGrid) gridState.animateScrollToItem(0) else listState.animateScrollToItem(0)
            handledScrollRequest = request
          }
        }
        SavedItems(
          rows, folderName, refreshing, isGrid, listState, gridState,
          onOpen = { onItemClick(mapOf("id" to it)) },
          onOptions = { onItemLongPress(mapOf("id" to it)) },
          onPull = { if (!refreshing) onRefresh(Unit) },
        )
      }
    }
  }

  init {
    addView(content, LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // Compose needs the attached RN window's lifecycle and saved-state owners.
    if (!isAttachedToWindow) {
      setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), MeasureSpec.getSize(heightMeasureSpec))
      return
    }
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    requestLayout()
  }

  fun dispose() = content.disposeComposition()
}

private val stashColors = darkColorScheme(
  background = Color(0xff0f0f14),
  surface = Color(0xff1a1a24),
  surfaceVariant = Color(0xff242434),
  onSurface = Color(0xfff0f0f8),
  onSurfaceVariant = Color(0xffa0a0ba),
  outlineVariant = Color(0xff2a2a3a),
  primary = Color(0xffb5abff),
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SavedItems(
  rows: List<FolderRow>,
  folderName: String,
  refreshing: Boolean,
  isGrid: Boolean,
  listState: LazyListState,
  gridState: LazyGridState,
  onOpen: (String) -> Unit,
  onOptions: (String) -> Unit,
  onPull: () -> Unit,
) {
  PullToRefreshBox(
    isRefreshing = refreshing,
    onRefresh = onPull,
    modifier = Modifier.fillMaxSize().background(stashColors.background),
  ) {
    val collectionModifier = Modifier.fillMaxSize().semantics {
      if (!refreshing) {
        customActions = listOf(CustomAccessibilityAction("Refresh saved items") { onPull(); true })
      }
    }
    // Leave the final row above the existing RN add button.
    val padding = PaddingValues(start = 8.dp, end = 8.dp, top = 8.dp, bottom = 88.dp)
    val spacing = Arrangement.spacedBy(8.dp)
    if (isGrid) {
      LazyVerticalGrid(
        columns = GridCells.Fixed(2),
        state = gridState,
        modifier = collectionModifier,
        contentPadding = padding,
        verticalArrangement = spacing,
        horizontalArrangement = spacing,
      ) {
        if (rows.isEmpty()) {
          item(span = { GridItemSpan(maxLineSpan) }) { EmptyFolder(folderName) }
        }
        items(rows, key = { it.id }) { row -> SavedItemCard(row, onOpen, onOptions) }
      }
    } else {
      LazyColumn(
        state = listState,
        modifier = collectionModifier,
        contentPadding = padding,
        verticalArrangement = spacing,
      ) {
        if (rows.isEmpty()) item { EmptyFolder(folderName) }
        items(rows, key = { it.id }) { row -> SavedItemCard(row, onOpen, onOptions) }
      }
    }
  }
}

@Composable
private fun EmptyFolder(folderName: String) {
  Column(
    Modifier.fillMaxWidth().padding(top = 80.dp, start = 24.dp, end = 24.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Text("Nothing here yet", color = stashColors.onSurface, style = MaterialTheme.typography.titleMedium)
    Text(
      "Share something to $folderName from any app.", color = stashColors.onSurfaceVariant,
      textAlign = TextAlign.Center,
    )
  }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SavedItemCard(row: FolderRow, onOpen: (String) -> Unit, onOptions: (String) -> Unit) {
  val shape = RoundedCornerShape(16.dp)
  Column(
    Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(shape)
      .background(stashColors.surface).border(1.dp, stashColors.outlineVariant, shape)
      .combinedClickable(
        role = Role.Button,
        onClickLabel = "Open item",
        onLongClickLabel = "Item options",
        onClick = { onOpen(row.id) },
        onLongClick = { onOptions(row.id) },
      ),
  ) {
    row.thumbnailUri?.let { uri -> key(uri) { LocalThumbnail(uri) } }
    Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
      Text(row.title, color = stashColors.onSurface, style = MaterialTheme.typography.titleSmall,
        maxLines = 2, overflow = TextOverflow.Ellipsis)
      Text(row.subtitle, color = stashColors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall,
        maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
  }
}

// Bound concurrent decodes as well as decoded dimensions; do not hold a second image cache.
private val thumbnailDispatcher = Dispatchers.IO.limitedParallelism(2)
private const val MAX_THUMBNAIL_PX = 1024

@Composable
private fun LocalThumbnail(uri: String) {
  val context = LocalContext.current.applicationContext
  val bitmap by produceState<ImageBitmap?>(null, uri, context) {
    value = withContext(thumbnailDispatcher) { readLocalThumbnail(context, uri) }
  }
  Box(Modifier.fillMaxWidth().aspectRatio(1.6f).background(stashColors.surfaceVariant)) {
    bitmap?.let { Image(it, contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
  }
}

private fun readLocalThumbnail(context: Context, value: String): ImageBitmap? {
  // Existing saved previews are app-private file:// URIs. No resolver or network fallback.
  if (!value.startsWith("file:///")) return null
  return try {
    val uri = Uri.parse(value)
    val path = uri.path ?: return null
    val file = File(path).canonicalFile
    val isPrivate = listOf(context.filesDir, context.cacheDir).any { root ->
      file.path.startsWith(root.canonicalPath + File.separator)
    }
    if (!isPrivate || !file.isFile) return null
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, options)
    if (options.outWidth <= 0 || options.outHeight <= 0) return null
    val largest = maxOf(options.outWidth, options.outHeight)
    var sample = 1
    while (largest / sample > MAX_THUMBNAIL_PX) sample *= 2
    options.inJustDecodeBounds = false
    options.inSampleSize = sample
    BitmapFactory.decodeFile(file.path, options)?.asImageBitmap()
  } catch (_: IOException) {
    null
  } catch (_: SecurityException) {
    null
  }
}
