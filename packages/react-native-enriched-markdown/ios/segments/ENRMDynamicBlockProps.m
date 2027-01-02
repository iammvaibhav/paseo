#import "ENRMDynamicBlockProps.h"

@implementation ENRMDynamicBlockProps

- (instancetype)init
{
  self = [super init];
  if (self) {
    _enableLinkPreview = YES;
    _enableBlockContextMenu = YES;
    _enableCodeBlockPress = NO;
  }
  return self;
}

#if !TARGET_OS_OSX
- (UIContextMenuConfiguration *)menuForBlock:(UIView<ENRMMenuBlock> *)block
                                        copy:(void (^)(void))copy
                              copyAsMarkdown:(void (^)(void))copyAsMarkdown
{
  NSArray<UIAction *> *appActions = self.blockMenuActions ? self.blockMenuActions(block) : nil;
  if (!self.enableBlockContextMenu && appActions.count == 0) {
    return nil;
  }
  NSMutableArray<UIAction *> *actions = [NSMutableArray arrayWithArray:appActions ?: @[]];
  [actions addObject:[UIAction actionWithTitle:self.menuCopyLabel ?: @""
                                         image:[UIImage systemImageNamed:@"doc.on.doc"]
                                    identifier:nil
                                       handler:^(__kindof UIAction *action) { copy(); }]];
  if (self.enableBlockContextMenu) {
    [actions addObject:[UIAction actionWithTitle:self.menuCopyAsMarkdownLabel ?: @""
                                           image:[UIImage systemImageNamed:@"doc.text"]
                                      identifier:nil
                                         handler:^(__kindof UIAction *action) { copyAsMarkdown(); }]];
  }
  UIMenu *menu = [UIMenu menuWithTitle:@"" children:actions];
  return [UIContextMenuConfiguration
      configurationWithIdentifier:nil
                  previewProvider:nil
                   actionProvider:^UIMenu *(NSArray<UIMenuElement *> *suggestedActions) { return menu; }];
}
#endif

@end
