"""Build the optical workbench from two verified Poly Haven glTFs and machined parts."""
import bpy, sys, math
from pathlib import Path
from mathutils import Vector, Matrix
from math import pi, sin, cos, radians
root=Path(__file__).resolve().parent
draft='draft' in sys.argv
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.preferences.filepaths.save_version=0
s=bpy.context.scene
s.render.engine='CYCLES'
s.cycles.samples=4 if draft else 15
s.cycles.use_denoising=True
s.cycles.max_bounces=4
s.cycles.sample_clamp_indirect=2
s.render.resolution_x=1920
s.render.resolution_y=1080
s.render.resolution_percentage=50 if draft else 100
s.render.image_settings.file_format='PNG'
s.render.image_settings.color_mode='RGB'
s.view_settings.view_transform='AgX'
s.view_settings.look='AgX - Medium High Contrast'
s.world=bpy.data.worlds.new('Midnight')
s.world.use_nodes=True
s.world.node_tree.nodes['Background'].inputs[0].default_value=(.07,.105,.15,1)
s.world.node_tree.nodes['Background'].inputs[1].default_value=.35
def material(name,color,metal,rough,grain=0):
 m=bpy.data.materials.new(name)
 m.use_nodes=True
 n=m.node_tree.nodes
 L=m.node_tree.links.new
 b=n['Principled BSDF']
 b.inputs['Base Color'].default_value=(*color,1)
 b.inputs['Metallic'].default_value=metal
 b.inputs['Roughness'].default_value=rough
 if grain:
  tex=n.new('ShaderNodeTexCoord')
  noise=n.new('ShaderNodeTexNoise')
  noise.inputs['Scale'].default_value=grain
  noise.inputs['Detail'].default_value=2
  L(tex.outputs['Object'],noise.inputs['Vector'])
  bump=n.new('ShaderNodeBump')
  bump.inputs['Strength'].default_value=.22
  bump.inputs['Distance'].default_value=.006
  L(noise.outputs['Fac'],bump.inputs['Height'])
  L(bump.outputs[0],b.inputs['Normal'])
  ramp=n.new('ShaderNodeValToRGB')
  for k,f in enumerate([.45,1.55]):
   ramp.color_ramp.elements[k].color=(*(v*f for v in color),1)
  L(noise.outputs['Fac'],ramp.inputs['Fac'])
  L(ramp.outputs[0],b.inputs['Base Color'])
 return m
deck=material('Honed navy enamel',(.012,.023,.038),.42,.47,56)
black=material('Rubber shadow',(.004,.006,.011),.16,.57)
iron=material('Blued steel',(.045,.067,.094),.84,.29,34)
brass=material('Old brass',(.51,.255,.084),.92,.29,51)
copper=material('Deep copper',(.225,.084,.027),.85,.34,49)
silver=material('Nickel',(.38,.42,.44),.92,.25,64)
def finish(m,bevel=0):
 o=bpy.context.object
 o.data.materials.append(m)
 o.name=m.name
 if bevel:
  mod=o.modifiers.new('Rolled edge','BEVEL')
  mod.width=bevel
  mod.segments=3
  mod.harden_normals=True
  o.modifiers.new('Flat faces','WEIGHTED_NORMAL')
 return o
def block(x,y,z,w,h,d,m,b=.01,a=0):
 bpy.ops.mesh.primitive_cube_add(size=1,location=(x,y,z))
 o=bpy.context.object
 o.dimensions=(w,h,d)
 bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
 o.rotation_euler.z=a
 return finish(m,b)
def cyl(x,y,z,r,d,m,axis=False,b=.008):
 bpy.ops.mesh.primitive_cylinder_add(vertices=64,radius=r,depth=d,location=(x,y,z),rotation=(0,pi/2 if axis else 0,0))
 return finish(m,b)
def screw(x,y,z,sz):
 cyl(x,y,z,sz*1.3,.02,black)
 cyl(x,y,z+.015,sz,.04,silver,b=.014)
 block(x,y,z+.035,sz*1.6,.015,.005,black,.002,x*3+y)
def place(asset,scale,x,y,z,rotation):
 bpy.ops.import_scene.gltf(filepath=str(root/'assets'/(asset+'_2k.gltf')))
 bpy.context.view_layer.update()
 objects=list(bpy.context.selected_objects)
 initial=[(o,o.matrix_world.copy()) for o in objects]
 parent=bpy.data.objects.new(asset+' cradle',None)
 s.collection.objects.link(parent)
 for o,world in initial:
  o.parent=parent
  o.matrix_parent_inverse=Matrix.Identity(4)
  o.matrix_basis=world
  if "spool_feed" in o.name: o.data.materials[0]=brass
  if o.name=="filmstrip_projector_8mm": o.data.materials[0]=iron
  if "spool_takeup" in o.name: o.data.materials[0]=iron
  if o.name.endswith(('_focus','_switch','_spool_arm','_feed_roller')): o.data.materials[0]=iron
  if any(word in o.name for word in ('schuko','cable','connector')): o.hide_render=True
 parent.scale=(scale,)*3
 parent.rotation_euler=(0,pi/2,radians(rotation))
 parent.location=(x,y,z)
 bpy.context.view_layer.update()
place('vintage_microscope',17,-7.65,-3.12,.91,88)
place('filmstrip_projector_8mm',15.7,10.42,-.45,1.58,182)
# Spin the ferrules with the centers of the real reels.
def ring(x,y,z,r,wire,m):
 bpy.ops.mesh.primitive_torus_add(location=(x,y,z),major_radius=r,minor_radius=wire,major_segments=112,minor_segments=10)
 return finish(m)
for reel in ('feed','takeup'):
 o=bpy.data.objects['filmstrip_projector_8mm_spool_'+reel]
 pts=[o.matrix_world @ Vector(v) for v in o.bound_box]
 x,y,z=sum(pts,Vector())/8
 z=max(v.z for v in pts)
 r=1.39 if reel=='feed' else 1.35
 ring(x,y,z,r-.058,.02,iron if reel=='feed' else brass)
 ring(x,y,z,r-.16,.013,copper)
 cyl(x,y,z+.04,.248,.11,iron)
 ring(x,y,z+.089,.21,.018,brass)
 cyl(x,y,z+.114,.133,.086,brass)
 screw(x,y,z+.161,.082)
 for i in range(10):
  a=pi/5*i+.15
  cyl(x+cos(a)*(r-.11),y+sin(a)*(r-.11),z+.006,.028,.025,silver,b=.006)
# Vertical guide in the cast frame under the film.
block(7.56,-.54,.42,1.07,5.4,.81,black,.11)
block(7.56,-.54,.87,1.02,5.28,.13,iron,.056)
for x in (7.13,7.21,7.91):
 block(x,-.54,.947,.035,5.18,.055,brass if x==7.21 else silver,.014)
for y in (-1.6,-.29,.48):
 cyl(7.31,y,1.078,.158,.273,iron)
 ring(7.31,y,1.21,.137,.019,brass)
 screw(7.31,y,1.221,.064)
for k in [-1,1]:
 for y in [-3.49,3.45]:
  x=7.44*k
  block(x,y,.038,.88,1.28,.14,iron,.055)
  block(x,y,.1,.79,1.18,.088,black,.04)
  for i in range(11):
   block(x,y+(i-5)*.096,.162,.73,.058,.075,iron,.014)
  for d in [-1,1]:
   block(x+d*.368,y,.198,.04,1.04,.042,copper,.008)
# Recessed flat plate with a double ferrule seam and a turned roller at the far edge.
block(0,0,-.47,24,15,.65,black)
block(0,0,-.16,14,8.44,.25,iron,.08)
block(0,0,-.09,13.88,8.28,.14,copper,.045)
block(0,0,-.062,13.82,8.21,.124,deck,.05)
for sign in [-1,1]:
 block(0,sign*4.47,-.1,20,.53,.27,iron,.04)
 block(0,sign*4.194,.015,17,.034,.034,brass)
 block(0,sign*3.956,.001,13.55,.015,.003,black,.001)
 block(0,sign*3.976,.002,13.55,.008,.004,iron,.001)
 for x in (-5.85,-3.75,-2.95,2.95,3.75,5.85):
  screw(x,sign*4.045,.002,.048)
 for x in (-5.9,-3.15,3.15,5.9):
  block(x,sign*4.4,.038,.35,.44,.09,black,.03)
  block(x,sign*4.4,.107,.29,.43,.09,iron,.025)
  screw(x,sign*4.35,.147,.074)
 for x in (-6.74,6.74):
  block(x,0,.001,.012,7.87,.004,iron,.001)
cyl(0,4.44,.15,.126,18,brass,True)
cyl(0,4.44,.15,.136,5.54,iron,True)
for sign in [-1,1]:
 for f in (1.94,2.71,4.38,5.19):
  cyl(sign*f,4.44,.15,.162,.36,iron,True)
  for i in [-1,1]:
   cyl(sign*f+i*.16,4.44,.15,.168,.033,brass,True)
   cyl(sign*f+i*.107,4.44,.15,.166,.016,silver,True)
 for i in range(20):
  block(sign*(.62+i*.112),-4.405,.035,.058,.297,.021,black,.009,-.24*sign)
 for x in (4.52,5.33):
  cyl(sign*x,-4.42,.072,.223,.13,black)
  cyl(sign*x,-4.42,.16,.19,.128,brass)
  cyl(sign*x,-4.42,.225,.164,.042,iron)
  screw(sign*x,-4.42,.244,.067)
  for i in range(30):
   a=2*pi*i/30
   block(sign*x+cos(a)*.19,-4.42+sin(a)*.19,.156,.013,.022,.108,copper,.003,a)
def aim(o,at):
 o.rotation_euler=(Vector(at)-o.location).to_track_quat('-Z','Y').to_euler()
def light(name,xyz,at,energy,color,w,h):
 l=bpy.data.lights.new(name,'AREA')
 l.energy=energy
 l.shape='RECTANGLE'
 l.size=w
 l.size_y=h
 l.color=color
 o=bpy.data.objects.new(name,l)
 s.collection.objects.link(o)
 o.location=xyz
 aim(o,at)
light('Tall cool window',(-4,6,7),(-4,0,0),520,(.61,.8,1),7,3)
light('Warm edge',(-9,-2,3),(-7,0,1),200,(1,.52,.23),1,5)
light('Thin cyan strip',(9,4,3),(7,0,.6),265,(.32,.75,1),.7,5)
light('Low reflector',(6,-5,4),(7,2,1),181,(1,.65,.39),3,1)
light('Edge of a softbox',(5.5,2.7,5.5),(6.6,2,1),24,(.95,.81,.71),.72,3)
light('Nickel edge',(8,-2,5.6),(7,-2,1),38,(.68,.88,1),.45,2.1)
light('Raking light',(-5.3,-2.3,4),(-7,-1,0),54,(.57,.86,1),.48,4)
light('Large skylight' ,(0,0,11),(0,0,0),330,(.63,.79,1),8,5)
bpy.ops.object.camera_add(location=(0,-3.4,26))
s.camera=bpy.context.object
s.camera.data.type='ORTHO'
s.camera.data.ortho_scale=16
aim(s.camera,(0,0,0))
s.render.filepath=str(root/('draft.png' if draft else 'bench.png'))
if not draft:
 bpy.ops.file.pack_all()
 bpy.ops.wm.save_as_mainfile(filepath=str(root/'bench.blend'),compress=True)
bpy.ops.render.render(write_still=True)
