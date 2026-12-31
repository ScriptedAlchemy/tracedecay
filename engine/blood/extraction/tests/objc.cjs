const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, read, readsInPlace } = require('../support.cjs');

test('test_objc_extract_imports', async () => {
  const file = await extract('sample.m', `#import <Foundation/Foundation.h>
#import "Connection.h"
#include <stdio.h>
`);
  assert.deepEqual(file.names('include'), ['Foundation/Foundation.h', 'Connection.h', 'stdio.h']);
});

test('test_objc_extract_preprocessor_defines', async () => {
  const file = await extract('sample.m', `#define MAX_RETRIES 3
#define DEFAULT_PORT 8080
`);
  assert.deepEqual(file.names('preprocessor_def'), ['MAX_RETRIES', 'DEFAULT_PORT']);
});

const LEVELS = ['LogLevelDebug', 'LogLevelInfo', 'LogLevelWarning', 'LogLevelError'];

test('test_objc_extract_ns_enum', async () => {
  const file = await read('sample.m', `typedef NS_ENUM(NSInteger, LogLevel) {
    LogLevelDebug,
    LogLevelInfo,
    LogLevelWarning,
    LogLevelError
};
`);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'), LEVELS);
  assert.deepEqual(file.members('LogLevel'), LEVELS);
});

test('test_objc_extract_protocol', async () => {
  const file = await extract('sample.m', `/// Protocol for serializable objects.
@protocol Serializable <NSObject>
- (NSDictionary *)toJson;
- (NSString *)toJsonString;
@end
`);
  assert.deepEqual(file.names('interface'), ['Serializable']);
  assert.deepEqual(file.names('method'), ['toJson', 'toJsonString']);
  assert.ok(file.refs('implements').includes('NSObject'));
});

test('test_objc_extract_class_interface', async () => {
  const file = await extract('sample.m', `/// Base class with shared functionality.
@interface Base : NSObject
@property (nonatomic, strong, readonly) NSString *name;
- (instancetype)initWithName:(NSString *)name;
- (NSString *)description;
@end
`);
  assert.deepEqual(file.names('class'), ['Base']);
  assert.deepEqual(file.names('property'), ['name']);
  assert.ok(file.refs('extends').includes('NSObject'));
  assert.deepEqual(file.names('method'), ['initWithName', 'description']);
});

test('test_objc_extract_class_with_protocol_conformance', async () => {
  const file = await extract('sample.m', `@interface Connection : Base <Serializable>
@property (nonatomic, assign) NSInteger port;
@property (nonatomic, assign, readonly) BOOL connected;
- (instancetype)initWithHost:(NSString *)host port:(NSInteger)port;
- (BOOL)connect;
- (void)disconnect;
+ (instancetype)connectionWithHost:(NSString *)host;
@end
`);
  assert.deepEqual(file.names('class'), ['Connection']);
  assert.ok(file.refs('extends').includes('Base'));
  assert.ok(file.refs('implements').includes('Serializable'));
  assert.deepEqual(file.names('property'), ['port', 'connected']);
  assert.deepEqual(file.names('method'), ['initWithHost:port:', 'connect', 'disconnect', 'connectionWithHost']);
});

test('test_objc_extract_implementation', async () => {
  const file = await extract('sample.m', `@implementation Base

- (instancetype)initWithName:(NSString *)name {
    self = [super init];
    if (self) {
        _name = [name copy];
    }
    return self;
}

- (NSString *)description {
    return [NSString stringWithFormat:@"%@(%@)",
            NSStringFromClass([self class]), self.name];
}

/// Private validation helper.
- (void)validate {
    NSAssert(self.name.length > 0, @"Name must not be empty");
}

@end
`);
  assert.deepEqual(file.names('impl'), ['Base']);
  assert.deepEqual(file.names('method'), ['initWithName', 'description', 'validate']);
  assert.deepEqual(file.calls(),
    ['super.init', 'name.copy', 'NSString.stringWithFormat', 'NSStringFromClass', 'self.class', 'NSAssert']);
  assert.deepEqual(file.pairs('contains'), [
    ['sample.m', 'Base'], ['Base', 'initWithName'], ['Base', 'description'], ['Base', 'validate'],
  ]);
});

test('test_objc_extract_c_function', async () => {
  const file = await extract('sample.m', `/// Top-level C function for logging.
void logMessage(LogLevel level, NSString *message) {
    NSLog(@"[%ld] %@", (long)level, message);
}
`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.signature]),
    [['logMessage', 'void logMessage(LogLevel level, NSString *message)']]);
  assert.deepEqual(file.calls(), ['NSLog']);
});

test('test_objc_message_expression_calls', async () => {
  const file = await extract('sample.m', `@implementation Foo

- (void)bar {
    [self doSomething];
    [NSString stringWithFormat:@"test"];
    NSLog(@"hello");
}

@end
`);
  // A message is `receiver.method`, and a C function keeps its bare name.
  assert.deepEqual(file.calls(), ['self.doSomething', 'NSString.stringWithFormat', 'NSLog']);
});

test('test_fixture_objc', async () => {
  // NS_ENUM is a macro the grammar cannot read as a whole, so this parse is partial.
  const file = await fixture('sample.m');
  assert.ok(file.node('sample.m', 'file'));
  assert.equal(file.all('include').length, 2);
  assert.deepEqual(file.names('preprocessor_def'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  assert.ok(file.node('LogLevel', 'enum'));
  assert.equal(file.all('enum_variant').length, 4);
  assert.ok(file.node('Serializable', 'interface'));
  for (const name of ['Base', 'Connection']) assert.ok(file.node(name, 'class'));
  assert.deepEqual(file.names('impl'), ['Base', 'Connection']);
  assert.deepEqual(file.names('property'), ['name', 'port', 'connected']);
  // An interface and its implementation share a name, and each has the methods it states.
  assert.deepEqual(file.members('Base'),
    ['name', 'initWithName', 'description', 'initWithName', 'description', 'validate']);
  assert.deepEqual(file.members('Connection'), [
    'port', 'connected', 'initWithHost:port:', 'connect', 'disconnect', 'connectionWithHost',
    'initWithHost:port:', 'connect', 'disconnect', 'connectionWithHost', 'toJson', 'toJsonString',
  ]);
  assert.ok(file.node('logMessage', 'function'));
  assert.deepEqual(file.refs('extends'), ['NSObject', 'Base']);
  assert.deepEqual(file.refs('implements'), ['NSObject', 'Serializable']);
  assert.deepEqual(file.calls(), [
    'super.init', 'name.copy', 'NSString.stringWithFormat', 'NSStringFromClass', 'self.class', 'NSAssert',
    'super.initWithName', 'NSLog', '[self alloc].initWithHost:port:', 'self.alloc', 'NSJSONSerialization.dataWithJSONObject:options:error:',
    'self.toJson', '[NSString alloc].initWithData:encoding:', 'NSString.alloc', 'NSLog',
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.m', 'int tiny(void) { return 1; }\n', line =>
    ['function', 'region.m::tiny', 'tiny', 'public', `${line}:0-${line}:28`, 'int tiny(void)']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.m', `#import <Foundation/Foundation.h>
#import "Kit.h"
#include CONFIG
#define LIMIT 8

typedef NS_ENUM(NSInteger, Side) {
	SideLeft,
	SideRight
};
typedef NS_OPTIONS(NSUInteger, Flags) {
	FlagA
};
typedef unsigned long Word;
typedef void (*Handler)(int);
typedef enum { OFF } Switch;
struct Hidden { int raw; };

@protocol Opener <NSObject, NSCopying>
@property (nonatomic) int unseen;
- (BOOL)open:(NSString *)name;
@end

@interface Box<T> : Base <Opener>
@property (nonatomic, strong) NSString *label;
@property (assign) NSInteger size;
- (void)grow:(int)by to:(int)limit;
+ (instancetype)boxOf:(int)size;
@end

@interface Box (Extras)
- (void)extra;
@end

@interface Lid : Box <Opener, NSCoding>
@end

@implementation Box
@synthesize label;
- (void)grow:(int)by to:(int)limit {
	[self log];
	fit(by, ^{ [limit apply:by]; });
}
@end

int shared;
int probe(int *at);
static int count(void) { return [[Box alloc] size] + probe(0); }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.m', 'kit/kit.m', 'public', '0:0-46:0', null],
      ['include', 'kit/kit.m::Foundation/Foundation.h', 'Foundation/Foundation.h', 'public', '0:0-1:0', '#import <Foundation/Foundation.h>'],
      ['include', 'kit/kit.m::Kit.h', 'Kit.h', 'public', '1:0-2:0', '#import "Kit.h"'],
      ['include', 'kit/kit.m::<unknown>', '<unknown>', 'public', '2:0-3:0', '#include CONFIG'],
      ['preprocessor_def', 'kit/kit.m::LIMIT', 'LIMIT', 'public', '3:0-4:0', '#define LIMIT 8'],
      // Only NS_ENUM and NS_OPTIONS make an enum. The one behind `Switch` and `struct Hidden` have no rows.
      ['enum', 'kit/kit.m::Side', 'Side', 'public', '5:0-8:2', 'typedef NS_ENUM(NSInteger, Side)'],
      ['enum_variant', 'kit/kit.m::Side::SideLeft', 'SideLeft', 'public', '6:1-6:9', 'SideLeft'],
      ['enum_variant', 'kit/kit.m::Side::SideRight', 'SideRight', 'public', '7:1-7:10', 'SideRight'],
      ['enum', 'kit/kit.m::Flags', 'Flags', 'public', '9:0-11:2', 'typedef NS_OPTIONS(NSUInteger, Flags)'],
      ['enum_variant', 'kit/kit.m::Flags::FlagA', 'FlagA', 'public', '10:1-10:6', 'FlagA'],
      ['typedef', 'kit/kit.m::Word', 'Word', 'public', '12:0-12:27', 'typedef unsigned long Word'],
      ['typedef', 'kit/kit.m::Handler', 'Handler', 'public', '13:0-13:29', 'typedef void (*Handler)(int)'],
      ['typedef', 'kit/kit.m::Switch', 'Switch', 'public', '14:0-14:28', 'typedef enum { OFF } Switch'],
      // A protocol has no rows for its properties.
      ['interface', 'kit/kit.m::Opener', 'Opener', 'public', '17:0-20:4', '@protocol Opener <NSObject, NSCopying>'],
      ['method', 'kit/kit.m::Opener::open', 'open', 'public', '19:0-19:30', '- (BOOL)open:(NSString *)name'],
      ['class', 'kit/kit.m::Box', 'Box', 'public', '22:0-27:4', '@interface Box<T> : Base <Opener>'],
      ['property', 'kit/kit.m::Box::label', 'label', 'public', '23:0-23:46', '@property (nonatomic, strong) NSString *label'],
      ['property', 'kit/kit.m::Box::size', 'size', 'public', '24:0-24:34', '@property (assign) NSInteger size'],
      // A selector of several labels keeps them all, and one label is the bare name.
      ['method', 'kit/kit.m::Box::grow:to:', 'grow:to:', 'public', '25:0-25:35', '- (void)grow:(int)by to:(int)limit'],
      ['method', 'kit/kit.m::Box::boxOf', 'boxOf', 'public', '26:0-26:32', '+ (instancetype)boxOf:(int)size'],
      // A category is a class of the same name. Its own name is only in the signature.
      ['class', 'kit/kit.m::Box', 'Box', 'public', '29:0-31:4', '@interface Box (Extras)'],
      ['method', 'kit/kit.m::Box::extra', 'extra', 'public', '30:0-30:14', '- (void)extra'],
      ['class', 'kit/kit.m::Lid', 'Lid', 'public', '33:0-34:4', '@interface Lid : Box <Opener, NSCoding>'],
      ['impl', 'kit/kit.m::Box', 'Box', 'public', '36:0-42:4', '@implementation Box'],
      ['method', 'kit/kit.m::Box::grow:to:', 'grow:to:', 'public', '38:0-41:1', '- (void)grow:(int)by to:(int)limit'],
      // A variable has no row, and `static` does not make a function private.
      ['function', 'kit/kit.m::probe', 'probe', 'public', '45:0-45:19', 'int probe(int *at)'],
      ['function', 'kit/kit.m::count', 'count', 'public', '46:0-46:64', 'static int count(void)'],
    ],
    edges: [
      ['contains', 'kit/kit.m', 'kit/kit.m::Foundation/Foundation.h', 0],
      ['contains', 'kit/kit.m', 'kit/kit.m::Kit.h', 1],
      ['contains', 'kit/kit.m', 'kit/kit.m::<unknown>', 2],
      ['contains', 'kit/kit.m', 'kit/kit.m::LIMIT', 3],
      ['contains', 'kit/kit.m', 'kit/kit.m::Side', 5],
      ['contains', 'kit/kit.m::Side', 'kit/kit.m::Side::SideLeft', 6],
      ['contains', 'kit/kit.m::Side', 'kit/kit.m::Side::SideRight', 7],
      ['contains', 'kit/kit.m', 'kit/kit.m::Flags', 9],
      ['contains', 'kit/kit.m::Flags', 'kit/kit.m::Flags::FlagA', 10],
      ['contains', 'kit/kit.m', 'kit/kit.m::Word', 12],
      ['contains', 'kit/kit.m', 'kit/kit.m::Handler', 13],
      ['contains', 'kit/kit.m', 'kit/kit.m::Switch', 14],
      ['contains', 'kit/kit.m', 'kit/kit.m::Opener', 17],
      ['contains', 'kit/kit.m::Opener', 'kit/kit.m::Opener::open', 19],
      ['contains', 'kit/kit.m', 'kit/kit.m::Box@22:0', 22],
      ['contains', 'kit/kit.m::Box@22:0', 'kit/kit.m::Box::label', 23],
      ['contains', 'kit/kit.m::Box@22:0', 'kit/kit.m::Box::size', 24],
      ['contains', 'kit/kit.m::Box@22:0', 'kit/kit.m::Box::grow:to:@25:0', 25],
      ['contains', 'kit/kit.m::Box@22:0', 'kit/kit.m::Box::boxOf', 26],
      ['contains', 'kit/kit.m', 'kit/kit.m::Box@29:0', 29],
      ['contains', 'kit/kit.m::Box@29:0', 'kit/kit.m::Box::extra', 30],
      ['contains', 'kit/kit.m', 'kit/kit.m::Lid', 33],
      ['contains', 'kit/kit.m', 'kit/kit.m::Box@36:0', 36],
      ['contains', 'kit/kit.m::Box@36:0', 'kit/kit.m::Box::grow:to:@38:0', 38],
      ['contains', 'kit/kit.m', 'kit/kit.m::probe', 45],
      ['contains', 'kit/kit.m', 'kit/kit.m::count', 46],
    ],
    references: [
      ['implements', 'kit/kit.m::Opener', 'NSObject', '17:18'],
      ['implements', 'kit/kit.m::Opener', 'NSCopying', '17:28'],
      // The type parameter in angle brackets is not an adopted protocol.
      ['extends', 'kit/kit.m::Box@22:0', 'Base', '22:20'],
      ['implements', 'kit/kit.m::Box@22:0', 'Opener', '22:26'],
      ['extends', 'kit/kit.m::Lid', 'Box', '33:17'],
      ['implements', 'kit/kit.m::Lid', 'Opener', '33:22'],
      ['implements', 'kit/kit.m::Lid', 'NSCoding', '33:30'],
      ['calls', 'kit/kit.m::Box::grow:to:@38:0', 'self.log', '39:1'],
      ['calls', 'kit/kit.m::Box::grow:to:@38:0', 'fit', '40:1'],
      ['calls', 'kit/kit.m::Box::grow:to:@38:0', 'limit.apply', '40:12'],
      // A message inside a receiver is a call of its own, after the one around it.
      ['calls', 'kit/kit.m::count', '[Box alloc].size', '46:32'],
      ['calls', 'kit/kit.m::count', 'Box.alloc', '46:33'],
      ['calls', 'kit/kit.m::count', 'probe', '46:53'],
    ],
    lost: [
      // NS_ENUM is a macro, so its body is never a whole parse.
      'retained parse incomplete: [SyntaxErrors]; first Error at 6:26',
    ],
  });
});

test('a generic class adopts the protocols after its superclass', async () => {
  const file = await extract('generic.m', `@interface Box<T> : Base <Readable>
@end
@interface Bag<T> : Base
@end
@interface Jar : Base<T> <Sized>
@end
`);
  assert.deepEqual(file.refs('extends'), ['Base', 'Base', 'Base']);
  assert.deepEqual(file.refs('implements'), ['Readable', 'Sized']);
});

test('a function pointer typedef has the name it declares', async () => {
  const file = await extract('handler.m', 'typedef void (*Handler)(int);\n');
  assert.deepEqual(file.names('typedef'), ['Handler']);
});

test('messages and methods are named by their whole selector', async () => {
  const file = await extract('selector.m', `@implementation Sum
- (void)add:(int)a to:(int)b { [x add:a to:b]; [x add:1]; [x reset]; }
- (id)init NS_DESIGNATED_INITIALIZER { return self; }
@end
`);
  assert.deepEqual(file.names('method'), ['add:to:', 'init']);
  assert.deepEqual(file.calls(), ['x.add:to:', 'x.add', 'x.reset']);
});

test('the alias of a forward enum macro is not a variant', async () => {
  const file = await read('forward.m', 'typedef NS_ENUM(NSInteger, Mode) Mode;\n');
  assert.deepEqual(file.names('enum'), ['Mode']);
  assert.deepEqual(file.names('enum_variant'), []);
});
